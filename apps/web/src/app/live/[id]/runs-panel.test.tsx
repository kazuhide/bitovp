import { fireEvent, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { renderWithQuery } from "@/test/render";
import { grafanaRunLink } from "./grafana-dashboard";
import { RunsPanel } from "./runs-panel";

const apiFetch = vi.fn();
vi.mock("@/lib/api", () => ({
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));
it("does not claim the channel never ran when history fails and offers recovery", async () => {
	apiFetch.mockRejectedValue(new Error("offline"));
	renderWithQuery(<RunsPanel channelId="channel" />);
	await screen.findByRole("alert", {}, { timeout: 1000 });
	expect(screen.queryByText(/never been started/i)).toBeNull();
	apiFetch.mockResolvedValue({ runs: [] });
	fireEvent.click(screen.getByRole("button", { name: "Retry" }));
	expect(await screen.findByText(/never been started/i)).toBeInTheDocument();
});

it("keeps the full historical window through a delayed receipt, independent of sample time", async () => {
	apiFetch.mockResolvedValue({
		runs: [
			{
				id: "previous",
				seq: 17,
				status: "STOPPED",
				createdAt: "2026-12-01T01:00:00Z",
				endedAt: "2026-12-01T05:00:00Z",
				lastHeartbeatAt: "2026-12-01T04:58:00Z",
				lastReceiptAt: "2026-12-01T05:01:00Z",
			},
		],
	});
	renderWithQuery(
		<RunsPanel
			channelId="channel"
			grafanaDashboard="https://monitor.example/d/bitovp-live"
		/>,
	);
	const link = await screen.findByRole("link", {
		name: "Open broadcast #17 in Grafana",
	});
	const url = new URL((link as HTMLAnchorElement).href);
	expect(url.searchParams.get("var-run")).toBe("previous");
	expect(url.searchParams.get("from")).toBe(
		String(Date.parse("2026-12-01T01:00:00Z")),
	);
	expect(url.searchParams.get("to")).toBe(
		String(Date.parse("2026-12-01T05:01:00Z")),
	);
	expect(screen.getByText(/Zoom to 3 hours/)).toBeVisible();
});

it("does not pin a recovered run to a stale end time", async () => {
	apiFetch.mockResolvedValue({
		runs: [
			{
				id: "running",
				seq: 18,
				status: "RUNNING",
				createdAt: "2026-12-01T01:00:00Z",
				endedAt: "2026-12-01T01:01:00Z",
			},
		],
	});
	renderWithQuery(
		<RunsPanel
			channelId="channel"
			grafanaDashboard="https://monitor.example/d/bitovp-live"
		/>,
	);
	const link = await screen.findByRole("link", {
		name: "Open broadcast #18 in Grafana",
	});
	const url = new URL((link as HTMLAnchorElement).href);
	expect(url.searchParams.get("var-run")).toBe("running");
	expect(url.searchParams.has("to")).toBe(false);
});

it("keeps the historical failed-run link through late Poll storage and the quick link at run end", () => {
	const run = {
		id: "failed",
		createdAt: "2025-01-01T00:00:00Z",
		endedAt: "2025-01-01T00:01:00Z",
		lastReceiptAt: "2025-01-01T00:15:01Z",
	};
	const base = "https://monitor.example/d/bitovp-live";
	const until = (mode: "full" | "recent") =>
		new URL(grafanaRunLink(base, "channel", run, mode)).searchParams.get("to");
	expect(until("full")).toBe(String(Date.parse(run.lastReceiptAt)));
	expect(until("recent")).toBe(String(Date.parse(run.endedAt)));
	run.lastReceiptAt = "2025-01-01T00:00:54Z";
	expect(until("full")).toBe(String(Date.parse(run.endedAt)));
});
