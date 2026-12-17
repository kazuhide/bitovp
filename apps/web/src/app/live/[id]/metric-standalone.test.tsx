import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_LOGOUT_KEY } from "@/lib/tenant-fetch";
import { renderLocalized } from "@/test/render";
import { MetricWindow } from "./metric-standalone";

vi.mock("@/lib/auth/use-session", () => ({
	useSession: () => ({
		isSuccess: true,
		data: { mode: "password", configured: true, authenticated: true },
	}),
}));
const stamp = (ms: number) => new Date(ms).toISOString();
const headers = { "x-bitovp-metrics-scope": "scope" };
const fetcher = vi.fn<typeof fetch>();
function body(ended = false, status = ended ? "STOPPED" : "RUNNING") {
	return Response.json(
		{
			channelId: "ch",
			status,
			runId: "r",
			from: stamp(0),
			to: stamp(180000),
			endedAt: ended ? stamp(199000) : null,
			streamIds: ["1"],
			serverNow: stamp(180000),
			series: [
				{
					key: "bit",
					unit: "Mbps",
					state: "ok",
					streamId: "1",
					points: [60_000, 120_000, 170_000].map((ms) => ({
						at: stamp(ms),
						value: 4.3,
						source: "poll",
					})),
				},
			],
		},
		{ headers },
	);
}
const windowProps = {
	channelId: "ch",
	runId: "r",
	seq: 42,
	name: "Test studio",
	start: 0,
	now: 180_000,
	hls: true,
	access: {
		scope: "scope",
		organizationId: "org",
		actor: null,
		user: null,
		role: "ADMIN",
		available: false,
		intervalSeconds: 60,
	},
};
async function tick(ms = 0) {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});
}
beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal(
		"fetch",
		fetcher.mockReset().mockImplementation(async () => body()),
	);
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});
describe("detached measurements", () => {
	it("keeps the focused series attached for repeated steps and Escape during a pin request", async () => {
		renderLocalized(
			<MetricWindow
				{...windowProps}
				initial={{ minutes: 30, keys: ["bit"] }}
			/>,
		);
		await tick();
		const slider = screen.getByRole("slider");
		slider.focus();
		const waiting = Promise.withResolvers<Response>();
		fetcher.mockImplementationOnce(() => waiting.promise);
		fireEvent.keyDown(slider, { key: "ArrowLeft" });
		expect(slider).toHaveFocus();
		expect(slider).toHaveAttribute("aria-valuenow", "170000");
		fireEvent.keyDown(slider, { key: "ArrowLeft" });
		expect(slider).toHaveAttribute("aria-valuenow", "120000");
		expect(slider).toHaveFocus();
		fireEvent.keyDown(slider, { key: "Escape" });
		await tick();
		expect(slider).toHaveFocus();
		expect(slider).toHaveAttribute("aria-valuenow", "180000");
		waiting.resolve(body());
		await tick();
		expect(slider).toHaveFocus();
	});
	it("checks for completion without sliding or repeatedly querying the pinned interval", async () => {
		renderLocalized(
			<MetricWindow
				{...windowProps}
				initial={{
					minutes: 30,
					keys: ["bit"],
					pin: { at: 120000, end: 180000 },
				}}
			/>,
		);
		await tick();
		fetcher
			.mockResolvedValueOnce(
				new Response(null, {
					headers: {
						...headers,
						"x-bitovp-run-ended-at": stamp(199000),
						"x-bitovp-run-status": "STOPPED",
					},
				}),
			)
			.mockResolvedValueOnce(body(true));
		await tick(30_000);
		await tick(90_000);
		expect(fetcher.mock.calls[1]?.[1]?.method).toBe("HEAD");
		expect(fetcher.mock.calls[2]?.[0]).toEqual(fetcher.mock.calls[0]?.[0]);
		expect(fetcher).toHaveBeenCalledTimes(3);
		expect(screen.getByText("Ended")).toBeInTheDocument();
		expect(screen.getByRole("slider")).toHaveAttribute(
			"aria-valuenow",
			"120000",
		);
	});
	it.each([
		true,
		false,
	])("follows an ERROR run resumed under the same ID (SSR error %s)", async (ssr) => {
		fetcher.mockImplementation(async (_url, opts) =>
			opts?.method === "HEAD"
				? new Response(null, {
						headers: { ...headers, "x-bitovp-run-status": "PROVISIONING" },
					})
				: body(),
		);
		if (!ssr) fetcher.mockResolvedValueOnce(body(true, "ERROR"));
		fetcher.mockResolvedValueOnce(body(true, "ERROR"));
		renderLocalized(
			<MetricWindow
				{...windowProps}
				now={200000}
				status={ssr ? "ERROR" : "RUNNING"}
				end={ssr ? 199000 : undefined}
				initial={{ minutes: 30, keys: ["bit"] }}
			/>,
		);
		await tick();
		expect(screen.getByText("Ended")).toBeInTheDocument();
		await tick(30000);
		expect(fetcher.mock.calls.at(-2)?.[1]?.method).toBe("HEAD");
		expect(screen.queryByText("Ended")).toBeNull();
		expect(screen.getByRole("slider")).toHaveAttribute(
			"aria-valuenow",
			"230000",
		);
		const calls = fetcher.mock.calls.length;
		await tick(30000);
		expect(fetcher.mock.calls).toHaveLength(calls + 1);
	});
	it.each([
		"logout",
		"forbidden",
		"unmount",
	])("removes pinned identity and samples on %s", async (event) => {
		const { unmount } = renderLocalized(
			<MetricWindow
				{...windowProps}
				initial={{ minutes: 30, keys: ["bit"] }}
			/>,
		);
		await tick();
		expect(document.title).toContain("Test studio");
		expect(screen.getByRole("slider")).toBeInTheDocument();
		if (event === "logout")
			act(() =>
				window.dispatchEvent(
					new StorageEvent("storage", { key: SESSION_LOGOUT_KEY }),
				),
			);
		else if (event === "forbidden") {
			fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }));
			await tick(30000);
		} else unmount();
		expect(document.title).not.toContain("Test studio");
		expect(screen.queryByRole("slider")).toBeNull();
		expect(screen.queryByText("Test studio")).toBeNull();
	});
});
