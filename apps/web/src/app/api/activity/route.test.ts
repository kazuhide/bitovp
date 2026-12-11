import { describe, expect, it, vi } from "vitest";
import { GET } from "./route";

const stubs = vi.hoisted(() => ({
	resolve: vi.fn(),
	subscribe: vi.fn(() => () => {}),
}));
vi.mock("@/lib/auth/tenancy", async (load) => ({
	...(await load<typeof import("@/lib/auth/tenancy")>()),
	resolveAuthenticatedContext: stubs.resolve,
}));
vi.mock("@/lib/server/activity-stream", async (load) => ({
	...(await load<typeof import("@/lib/server/activity-stream")>()),
	subscribeToActivity: stubs.subscribe,
}));

describe("GET /api/activity", () => {
	it("rejects bad sessions before subscribing", async () => {
		const { AuthContextError } = await import("@/lib/auth/tenancy");
		stubs.resolve.mockRejectedValueOnce(
			new AuthContextError(401, "Authentication required"),
		);
		const response = await GET(
			new Request("https://bitovp.example/api/activity"),
		);
		expect(response.status).toBe(401);
		expect(stubs.subscribe).not.toHaveBeenCalled();
	});

	it("binds the stream to the authorized organization, ignoring query and untrusted routing headers", async () => {
		stubs.resolve.mockResolvedValueOnce({
			organizationId: "00000000-0000-4000-8000-000000000001",
			actor: "user:1",
		});
		const response = await GET(
			new Request("https://bitovp.example/api/activity?organizationId=other", {
				headers: { "x-bitovp-organization-id": "other" },
			}),
		);
		expect(response.status).toBe(200);
		expect(stubs.subscribe).toHaveBeenCalledWith(
			"00000000-0000-4000-8000-000000000001",
			expect.any(Function),
		);
		await response.body?.cancel();
	});
});
