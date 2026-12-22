import { describe, expect, it, vi } from "vitest";
import { GET, HEAD } from "./route";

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

describe("HEAD /api/activity", () => {
	it("checks browser identity without opening an event stream", async () => {
		const { AuthContextError } = await import("@/lib/auth/tenancy");
		const request = (headers = {}) =>
			new Request("https://bitovp.example/api/activity", {
				method: "HEAD",
				headers,
			});
		stubs.subscribe.mockClear();
		const calls = stubs.resolve.mock.calls.length;
		expect(
			(await HEAD(request({ authorization: "Bearer bo_fixture" }))).status,
		).toBe(403);
		expect(stubs.resolve.mock.calls).toHaveLength(calls);
		stubs.resolve.mockRejectedValueOnce(
			new AuthContextError(401, "Authentication required"),
		);
		expect((await HEAD(request())).status).toBe(401);
		stubs.resolve.mockResolvedValueOnce({ organizationId: "org" });
		const success = await HEAD(request());
		expect(success.status).toBe(204);
		expect(success.body).toBeNull();
		expect(stubs.subscribe).not.toHaveBeenCalled();
	});
});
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
	it("closes view-as activity at its own earlier expiry", async () => {
		vi.useFakeTimers();
		try {
			const unsubscribe = vi.fn();
			stubs.subscribe.mockImplementationOnce(() => unsubscribe);
			const now = Date.now();
			stubs.resolve.mockResolvedValueOnce({
				organizationId: "00000000-0000-4000-8000-000000000001",
				actor: "user:1",
				isImpersonating: true,
				payload: {
					mode: "users",
					exp: now + 60_000,
					abs: now + 120_000,
					impersonationExpiresAt: now + 100,
				},
			});
			const response = await GET(
				new Request("https://bitovp.example/api/activity"),
			);
			await vi.advanceTimersByTimeAsync(99);
			expect(unsubscribe).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(unsubscribe).toHaveBeenCalledTimes(1);
			expect(await response.text()).toBe(": connected\n\n");
		} finally {
			vi.useRealTimers();
		}
	});
});
