import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_LOGOUT_KEY } from "@/lib/tenant-fetch";
import type { MetricView } from "./metric-window";
import { useMetricFeed } from "./use-metric-feed";

const principal = {
	mode: "users",
	authenticated: true,
	configured: true,
	role: "OPERATOR",
	actorUserId: "a",
	effectiveUserId: "a",
	organizationId: "org",
};
vi.mock("@/lib/auth/use-session", () => ({
	useSession: () => ({ isSuccess: true, data: principal }),
}));

const source = {
	access: {
		scope: "scope",
		actor: "a",
		user: "a",
		role: "OPERATOR",
		organizationId: "org",
		available: true,
		intervalSeconds: 60,
	},
	channelId: "channel",
	runId: "run",
	start: 0,
	end: 4_000_000,
	ended: false,
	view: { minutes: 30, keys: ["bit"] } as MetricView,
};
const fetcher = vi.fn<typeof fetch>();
function reply(status = 200, scope = "scope", body: object = {}) {
	return Response.json(
		{
			channelId: "channel",
			runId: "run",
			serverNow: "2026-12-17T10:20:00Z",
			streamIds: ["1"],
			series: [{ key: "bit", state: "ok", points: [] }],
			...body,
		},
		{ status, headers: { "x-bitovp-metrics-scope": scope } },
	);
}
async function advance(ms = 0) {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});
}
beforeEach(() => {
	vi.useFakeTimers();
	fetcher.mockReset().mockImplementation(async () => reply());
	vi.stubGlobal("fetch", fetcher);
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});
describe("additional run measurements", () => {
	it("does not reuse a clipped empty result as evidence for a corrected interval", async () => {
		const stamp = new Date(1200000).toISOString();
		const waiting = Promise.withResolvers<Response>();
		fetcher
			.mockResolvedValueOnce(
				reply(200, "scope", {
					from: stamp,
					to: stamp,
					status: "STOPPED",
					windowEnd: stamp,
					series: [{ key: "bit", state: "empty", points: [] }],
				}),
			)
			.mockImplementationOnce(() => waiting.promise);
		const { result, rerender } = renderHook(
			(end: number) => useMetricFeed({ ...source, ended: true, end }, true),
			{ initialProps: 3600000 },
		);
		await advance();
		rerender(1200000);
		expect(result.current.waiting).toBe(true);
		expect(result.current.series[0]).toMatchObject({
			loading: true,
			points: [],
		});
		waiting.resolve(
			reply(200, "scope", {
				from: new Date(0).toISOString(),
				to: stamp,
				series: [
					{ key: "bit", state: "ok", points: [{ at: stamp, value: 9 }] },
				],
			}),
		);
		await advance();
		expect(result.current.waiting).toBe(false);
		expect(result.current.series[0]?.points[0]?.value).toBe(9);
	});
	it("never polls while folded, freezes a selected window and stops after the terminal response", async () => {
		const { result, rerender } = renderHook(
			({ open, view }) => useMetricFeed({ ...source, view }, open),
			{ initialProps: { open: false, view: source.view } },
		);
		await advance(60_000);
		expect(fetcher).not.toHaveBeenCalled();
		rerender({ open: true, view: source.view });
		await advance();
		expect(result.current.series).toHaveLength(1);
		await advance(30_000);
		expect(fetcher).toHaveBeenCalledTimes(2);
		const fixed = { ...source.view, pin: { at: 600_000, end: 1_800_000 } };
		rerender({ open: true, view: fixed });
		await advance(90_000);
		expect(fetcher).toHaveBeenCalledTimes(3);
		const query = new URL(
			String(fetcher.mock.calls[2]?.[0]),
			"https://local.test",
		).searchParams;
		expect(query.get("from")).toBe(new Date(0).toISOString());
		expect(query.get("to")).toBe(new Date(1_800_000).toISOString());
		rerender({ open: false, view: fixed });
		expect(result.current.series).toHaveLength(0);
		fetcher.mockResolvedValueOnce(
			reply(200, "scope", { endedAt: "2026-12-17T10:30:00Z" }),
		);
		rerender({ open: true, view: source.view });
		await advance(90_000);
		expect(fetcher).toHaveBeenCalledTimes(4);
		expect(result.current.endedAt).toBeTruthy();
	});
	it("respects independent playback cadence, including configured intervals", async () => {
		renderHook(() =>
			useMetricFeed(
				{
					...source,
					access: { ...source.access, intervalSeconds: 120 },
					view: { ...source.view, keys: ["bit", "views"], stream: "1" },
				},
				true,
			),
		);
		await advance(120_000);
		expect(
			fetcher.mock.calls.filter(([u]) =>
				String(u).includes("metrics=bit&streamId=1"),
			),
		).toHaveLength(5);
		expect(
			fetcher.mock.calls.filter(([u]) => String(u).endsWith("metrics=views")),
		).toHaveLength(2);
	});
	it("aborts superseded requests and discards late data even when a transport ignores cancellation", async () => {
		const late = Promise.withResolvers<Response>();
		fetcher.mockImplementationOnce(() => late.promise);
		const { rerender, result } = renderHook(
			(minutes: 15 | 30) =>
				useMetricFeed({ ...source, view: { ...source.view, minutes } }, true),
			{ initialProps: 30 as 15 | 30 },
		);
		rerender(15);
		await advance();
		expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
		late.resolve(reply(200, "scope", { streamIds: ["old"] }));
		await advance();
		expect(result.current.streamIds).toEqual(["1"]);
	});
	it("rechecks on visibility recovery, removing previous measurements while hidden", async () => {
		const { result } = renderHook(() => useMetricFeed(source, true));
		await advance();
		expect(result.current.series.length).toBe(1);
		act(() => window.dispatchEvent(new Event("pagehide")));
		await advance(90_000);
		expect(result.current.series).toEqual([]);
		expect(fetcher).toHaveBeenCalledTimes(1);
		act(() => window.dispatchEvent(new Event("pageshow")));
		await advance();
		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(result.current.series.length).toBe(1);
	});
	it("keeps stale samples on transient failure but removes them on sign-out", async () => {
		const { result } = renderHook(() => useMetricFeed(source, true));
		await advance();
		fetcher.mockResolvedValueOnce(reply(503));
		await advance(30_000);
		expect(result.current.failed).toBe(true);
		expect(result.current.staleAt).toBeTruthy();
		expect(result.current.series.length).toBe(1);
		act(() => result.current.retry());
		await advance();
		expect(result.current.failed).toBeFalsy();
		act(() =>
			window.dispatchEvent(
				new StorageEvent("storage", { key: SESSION_LOGOUT_KEY }),
			),
		);
		await advance(90_000);
		expect(result.current.series).toEqual([]);
		expect(result.current.revoked).toBe(true);
		expect(fetcher).toHaveBeenCalledTimes(3);
	});
	it.each([
		401, 403, 404, 409, 200,
	])("clears and stops after status %i or a mismatched scope", async (status) => {
		const { result } = renderHook(() => useMetricFeed(source, true));
		await advance();
		fetcher.mockResolvedValueOnce(reply(status, "other"));
		await advance(120_000);
		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(result.current.revoked).toBe(true);
		expect(result.current.series).toEqual([]);
	});
	it("withholds the previous user's data and rejects responses bound to another run", async () => {
		const { rerender, result } = renderHook(
			(user: string) =>
				useMetricFeed({ ...source, access: { ...source.access, user } }, true),
			{ initialProps: "a" },
		);
		await advance();
		expect(result.current.series).toHaveLength(1);
		rerender("b");
		expect(result.current.series).toHaveLength(0);
		fetcher.mockResolvedValueOnce(reply(200, "scope", { runId: "previous" }));
		rerender("a");
		await advance();
		expect(result.current.revoked).toBe(true);
		expect(result.current.series).toHaveLength(0);
	});
});
