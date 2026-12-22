import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testActivityStream } from "@/test/activity-stream";
import { renderWithQuery } from "@/test/render";

const apiFetch = vi.fn();
vi.mock("@/lib/api", () => ({
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));

import { PushHeartbeatLog } from "./push-heartbeat-log";

const props = {
	channelId: "channel",
	runId: "run",
	currentRunId: "run",
	currentRunActive: true,
	currentRunStatus: "RUNNING" as const,
	open: true,
};
it("reads the selected current latest page once per stopping/terminal transition, without a new timer", async () => {
	const view = renderWithQuery(<PushHeartbeatLog {...props} />);
	view.client.setDefaultOptions({
		queries: { retry: false, staleTime: 15_000 },
	});
	await screen.findByText("2026-09-07T00:00:02.123Z");
	for (const [status, seconds] of [
		["STOPPING", 4],
		["STOPPED", 6],
	] as const) {
		apiFetch.mockResolvedValue({
			...page,
			run: { id: "run", status },
			rows: [receipt(status, seconds)],
		});
		view.rerender(
			<PushHeartbeatLog
				{...props}
				currentRunActive={false}
				currentRunStatus={status}
			/>,
		);
		await screen.findByText(`2026-09-07T00:00:0${seconds}.123Z`);
	}
	expect(apiFetch).toHaveBeenCalledTimes(3);
	vi.useFakeTimers();
	await act(async () => {
		await vi.advanceTimersByTimeAsync(6000);
	});
	expect(apiFetch).toHaveBeenCalledTimes(3);
});
it("keeps inspected rows frozen through shutdown and shows the terminal snapshot on close", async () => {
	const view = renderWithQuery(<PushHeartbeatLog {...props} />);
	view.client.setDefaultOptions({
		queries: { retry: false, staleTime: 15_000 },
	});
	const toggle = (
		await screen.findAllByText("Details", { selector: "summary" })
	)[0] as HTMLElement;
	await userEvent.click(toggle);
	await screen.findByText("Inspecting · refresh paused");
	for (const status of ["STOPPING", "STOPPED"] as const) {
		apiFetch.mockResolvedValue({
			...page,
			run: { id: "run", status },
			rows: [receipt("tail", 6)],
		});
		const count = apiFetch.mock.calls.length;
		view.rerender(
			<PushHeartbeatLog
				{...props}
				currentRunActive={false}
				currentRunStatus={status}
			/>,
		);
		await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(count + 1));
		expect(toggle.closest("details")).toHaveAttribute("open");
		expect(
			screen.queryByText("2026-09-07T00:00:06.123Z"),
		).not.toBeInTheDocument();
	}
	await userEvent.click(toggle);
	expect(
		await screen.findByText("2026-09-07T00:00:06.123Z"),
	).toBeInTheDocument();
	expect(
		screen.queryByText("Inspecting · refresh paused"),
	).not.toBeInTheDocument();
});
it.each([
	"history",
	"older",
])("does not replace or refetch the selected %s page on current-run shutdown", async (mode) => {
	const selected = { ...props, runId: mode === "history" ? "old-run" : "run" };
	if (mode === "history")
		apiFetch.mockResolvedValue({
			...page,
			run: { id: selected.runId, status: "STOPPED" },
		});
	const view = renderWithQuery(<PushHeartbeatLog {...selected} />);
	await screen.findByText("2026-09-07T00:00:02.123Z");
	if (mode === "older") {
		await userEvent.click(
			screen.getByRole("button", { name: "Older receipts" }),
		);
		await waitFor(() =>
			expect(apiFetch.mock.calls.at(-1)?.[0]).toContain("cursor=older"),
		);
	}
	const count = apiFetch.mock.calls.length;
	view.rerender(
		<PushHeartbeatLog
			{...selected}
			currentRunActive={false}
			currentRunStatus="STOPPED"
		/>,
	);
	vi.useFakeTimers();
	await act(async () => {
		await vi.advanceTimersByTimeAsync(6000);
	});
	expect(apiFetch).toHaveBeenCalledTimes(count);
	expect(screen.getByText("2026-09-07T00:00:02.123Z")).toBeInTheDocument();
	if (mode === "older")
		expect(
			screen.getByRole("button", { name: "Latest receipts" }),
		).toBeInTheDocument();
});
function receipt(id: string, seconds = 0) {
	return {
		id,
		receivedAt: `2026-09-07T00:00:0${seconds}.123Z`,
		sampledAt: `2026-09-07T00:00:0${seconds}.000Z`,
		value: {
			ingest: {
				status: "CONNECTED",
				streams: [{ mediaType: "VIDEO", incomingBitrate: 500000, rate: 30 }],
			},
			output: { segments: { totalProcessingStatsMs: { mean: 45 } } },
		},
	};
}
const page = {
	run: { id: "run", status: "RUNNING" },
	rows: [receipt("b", 2), receipt("a")],
	nextCursor: "older",
};
beforeEach(() => {
	apiFetch.mockReset().mockResolvedValue(page);
	Object.defineProperty(document, "visibilityState", {
		configurable: true,
		value: "visible",
	});
});
let activity: ReturnType<typeof testActivityStream> | undefined;
const receiptCommitted = {
	area: "live",
	kind: "heartbeat",
	channelId: "channel",
	runId: "run",
};

afterEach(() => {
	activity?.close();
	activity = undefined;
	vi.useRealTimers();
});
it.each(
	(["en", "ja"] as const).flatMap((locale) =>
		["inactive", "terminal", "history", "older"].map((mode) => ({
			locale,
			mode,
		})),
	),
)("does not promise detail-close refresh for $mode in $locale", async ({
	locale,
	mode,
}) => {
	if (mode === "terminal")
		apiFetch.mockResolvedValue({
			...page,
			run: { id: "run", status: "STOPPED" },
		});
	renderWithQuery(
		<PushHeartbeatLog
			{...props}
			currentRunActive={mode !== "inactive"}
			currentRunId={mode === "history" ? "new-run" : "run"}
		/>,
		locale,
	);
	if (mode === "older")
		await userEvent.click(
			await screen.findByRole("button", {
				name: locale === "en" ? "Older receipts" : "古い受信",
			}),
		);
	const toggle = (
		await screen.findAllByText(locale === "en" ? "Details" : "詳細", {
			selector: "summary",
		})
	)[0] as HTMLElement;
	await userEvent.click(toggle);
	await waitFor(() =>
		expect(toggle.closest("details")).toHaveAttribute("open"),
	);
	expect(
		screen.queryByText(
			locale === "en" ? "Inspecting · refresh paused" : "閲覧中・更新停止",
		),
	).not.toBeInTheDocument();
	const historical = mode === "terminal" || mode === "history";
	expect(
		screen.getByText(
			locale === "en"
				? historical
					? "History"
					: "Auto-refresh paused"
				: historical
					? "履歴"
					: "自動更新停止",
		),
	).toBeInTheDocument();
	await userEvent.click(toggle);
	vi.useFakeTimers();
	const count = apiFetch.mock.calls.length;
	await act(async () => {
		await vi.advanceTimersByTimeAsync(6000);
	});
	expect(apiFetch).toHaveBeenCalledTimes(count);
});
it("renders every receipt and both clocks, numeric safe details, without current-health claims", async () => {
	renderWithQuery(<PushHeartbeatLog {...props} />);
	await screen.findByText("Push heartbeat receipts");
	await waitFor(() => expect(screen.getAllByRole("row")).toHaveLength(3));
	expect(screen.getAllByText("4.00")).toHaveLength(2);
	expect(screen.getByText("2026-09-07T00:00:02.123Z")).toBeInTheDocument();
	expect(screen.getByText("2026-09-07T00:00:02.000Z")).toBeInTheDocument();
	await userEvent.click(
		screen.getAllByText("Details", { selector: "summary" })[0] as HTMLElement,
	);
	expect(
		await screen.findByText(/"incomingBitrate": 500000/),
	).toBeInTheDocument();
	expect(screen.queryByText("Healthy")).not.toBeInTheDocument();
});
it("reads a committed receipt on the open latest page and stays idle without another event", async () => {
	vi.useFakeTimers();
	const view = renderWithQuery(<PushHeartbeatLog {...props} />);
	activity = testActivityStream(view.client);
	await act(async () => {
		await vi.advanceTimersByTimeAsync(1_000);
	});
	const count = apiFetch.mock.calls.length;
	apiFetch.mockResolvedValue({
		...page,
		rows: [receipt("c", 4), ...page.rows],
	});
	activity.send(receiptCommitted);
	await act(async () => {
		await vi.advanceTimersByTimeAsync(5_100);
	});
	expect(apiFetch).toHaveBeenCalledTimes(count + 1);
	expect(screen.getAllByRole("row")).toHaveLength(4);
	await act(() => vi.advanceTimersByTimeAsync(60_000));
	expect(apiFetch).toHaveBeenCalledTimes(count + 1);
});
it.each([
	{ open: false },
	{ currentRunId: "new-run" },
	{ currentRunActive: false },
	{ currentRunEnded: true },
])("does not subscribe closed/historical/terminal %j", async (patch) => {
	vi.useFakeTimers();
	const view = renderWithQuery(<PushHeartbeatLog {...props} {...patch} />);
	activity = testActivityStream(view.client);
	await act(async () => {
		await vi.advanceTimersByTimeAsync(10);
	});
	expect(activity.connections()).toBe(0);
	const count = apiFetch.mock.calls.length;
	await act(async () => {
		await vi.advanceTimersByTimeAsync(6000);
	});
	expect(apiFetch).toHaveBeenCalledTimes(count);
});
it("disconnects on older pages and in the background; foreground latest receives changes", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	const view = renderWithQuery(<PushHeartbeatLog {...props} />);
	activity = testActivityStream(view.client);
	await act(() => vi.advanceTimersByTimeAsync(1_000));
	expect(activity.connections()).toBe(1);
	await userEvent
		.setup({ advanceTimers: vi.advanceTimersByTime })
		.click(await screen.findByRole("button", { name: "Older receipts" }));
	await waitFor(() =>
		expect(apiFetch.mock.calls.at(-1)?.[0]).toContain("cursor=older"),
	);
	const count = apiFetch.mock.calls.length;
	await act(async () => {
		await vi.advanceTimersByTimeAsync(6000);
	});
	expect(apiFetch).toHaveBeenCalledTimes(count);
	expect(activity.connections()).toBe(0);
	fireEvent.click(screen.getByRole("button", { name: "Latest receipts" }));
	await act(async () => {
		await vi.advanceTimersByTimeAsync(1_000);
	});
	expect(activity.connections()).toBe(1);
	Object.defineProperty(document, "visibilityState", {
		configurable: true,
		value: "hidden",
	});
	fireEvent(document, new Event("visibilitychange"));
	const background = apiFetch.mock.calls.length;
	await act(async () => {
		await vi.advanceTimersByTimeAsync(6000);
	});
	expect(apiFetch).toHaveBeenCalledTimes(background);
	expect(activity.connections()).toBe(0);
});
it("does not display a current-run response while inspecting an earlier run", async () => {
	renderWithQuery(<PushHeartbeatLog {...props} runId="old-run" />);
	expect(
		await screen.findByRole("button", { name: "Retry" }),
	).toBeInTheDocument();
	expect(
		screen.queryByText("2026-09-07T00:00:02.123Z"),
	).not.toBeInTheDocument();
});
it("read failure is not an empty-success message, and retry is explicit", async () => {
	apiFetch.mockRejectedValue(new Error("offline"));
	renderWithQuery(<PushHeartbeatLog {...props} />);
	expect(
		await screen.findByRole("button", { name: "Retry" }),
	).toBeInTheDocument();
	expect(screen.queryByText("No Push receipts")).not.toBeInTheDocument();
});
it("shows a compact historical empty state and opens receipt policy on demand", async () => {
	apiFetch.mockResolvedValue({
		run: { id: "run", status: "STOPPED" },
		rows: [],
	});
	renderWithQuery(
		<PushHeartbeatLog
			{...props}
			currentRunActive={false}
			currentRunStatus="STOPPED"
		/>,
	);
	expect(await screen.findByText("History")).toBeInTheDocument();
	expect(await screen.findByText("No Push receipts")).toBeInTheDocument();
	expect(screen.queryByText("0 rows loaded")).not.toBeInTheDocument();
	expect(screen.queryByRole("note")).not.toBeInTheDocument();
	const user = userEvent.setup();
	await user.tab();
	expect(
		screen.getByRole("button", {
			name: "Push heartbeat receipts — more information",
		}),
	).toHaveFocus();
	await user.keyboard("{Enter}");
	expect(await screen.findByRole("note")).toHaveTextContent(
		/verified.+retries/i,
	);
	await user.keyboard("{Escape}");
	await waitFor(() =>
		expect(screen.queryByRole("note")).not.toBeInTheDocument(),
	);
	expect(
		screen.getByRole("button", {
			name: "Push heartbeat receipts — more information",
		}),
	).toHaveFocus();
});
it("has Japanese copy", async () => {
	renderWithQuery(<PushHeartbeatLog {...props} />, "ja");
	expect(
		await screen.findByText("Push Heartbeat 受信ログ"),
	).toBeInTheDocument();
	expect(await screen.findByText("アプリ受信時刻")).toBeInTheDocument();
});
it("pauses while inspecting a stable receipt drawer and resumes on close", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	const view = renderWithQuery(<PushHeartbeatLog {...props} />);
	activity = testActivityStream(view.client);
	const toggle = (
		await screen.findAllByText("Details", { selector: "summary" })
	)[0] as HTMLElement;
	await act(() => vi.advanceTimersByTimeAsync(1_000));
	await userEvent
		.setup({ advanceTimers: vi.advanceTimersByTime })
		.click(toggle);
	expect(
		await screen.findByText("Inspecting · refresh paused"),
	).toBeInTheDocument();
	const detail = toggle.closest("details") as HTMLDetailsElement;
	const count = apiFetch.mock.calls.length;
	activity.send(receiptCommitted);
	await act(async () => {
		await vi.advanceTimersByTimeAsync(6000);
	});
	expect(apiFetch).toHaveBeenCalledTimes(count);
	expect(detail.open).toBe(true);
	detail.open = false;
	fireEvent(detail, new Event("toggle"));
	await act(async () => {
		await vi.advanceTimersByTimeAsync(1_000);
	});
	expect(apiFetch).toHaveBeenCalledTimes(count + 1);
});
it("stops fast refresh once its own response says terminal, even before channel refresh", async () => {
	apiFetch.mockResolvedValue({
		...page,
		run: { id: "run", status: "STOPPED" },
	});
	vi.useFakeTimers();
	renderWithQuery(<PushHeartbeatLog {...props} />);
	await act(async () => {
		await vi.advanceTimersByTimeAsync(10);
	});
	const count = apiFetch.mock.calls.length;
	await act(async () => {
		await vi.advanceTimersByTimeAsync(6000);
	});
	expect(apiFetch).toHaveBeenCalledTimes(count);
});
it("an already in-flight response cannot remove an inspected receipt or move its scroll position", async () => {
	const view = renderWithQuery(<PushHeartbeatLog {...props} />);
	const toggle = (
		await screen.findAllByText("Details", { selector: "summary" })
	)[0] as HTMLElement;
	let complete: (value: typeof page) => void = () => {
		throw new Error("pending read missing");
	};
	apiFetch.mockImplementationOnce(
		() =>
			new Promise<typeof page>((resolve) => {
				complete = resolve;
			}),
	);
	act(() => {
		void view.client.refetchQueries({
			queryKey: ["live-run-heartbeat-receipts"],
		});
	});
	await userEvent.click(toggle);
	await screen.findByText("Inspecting · refresh paused");
	const container = screen.getByRole("table").parentElement as HTMLElement;
	container.scrollTop = 40;
	await act(async () => {
		complete({ ...page, rows: [receipt("replacement", 4)] });
	});
	expect(toggle.closest("details")).toHaveAttribute("open");
	expect(screen.getAllByRole("row")).toHaveLength(3);
	expect(
		screen.queryByText("2026-09-07T00:00:04.123Z"),
	).not.toBeInTheDocument();
	expect(container.scrollTop).toBe(40);
});
it("shows newest received first even when provider sample clocks arrive out of order", async () => {
	apiFetch.mockResolvedValue({
		...page,
		rows: [
			{ ...receipt("b", 2), sampledAt: receipt("a").sampledAt },
			{ ...receipt("a"), sampledAt: receipt("b", 2).sampledAt },
		],
	});
	renderWithQuery(<PushHeartbeatLog {...props} />);
	await waitFor(() => expect(screen.getAllByRole("row")).toHaveLength(3));
	expect(screen.getAllByRole("row")[1]).toHaveAttribute("data-receipt-id", "b");
	expect(screen.getAllByRole("row")[2]).toHaveAttribute("data-receipt-id", "a");
});
it("starts receiving events when the cached provisioning run becomes active", async () => {
	apiFetch.mockResolvedValue({
		...page,
		run: { id: "run", status: "PROVISIONING" },
		rows: [],
	});
	vi.useFakeTimers();
	const view = renderWithQuery(
		<PushHeartbeatLog {...props} currentRunActive={false} />,
	);
	activity = testActivityStream(view.client);
	await act(async () => {
		await vi.advanceTimersByTimeAsync(10);
	});
	expect(activity.connections()).toBe(0);
	const count = apiFetch.mock.calls.length;
	apiFetch.mockResolvedValue(page);
	view.rerender(<PushHeartbeatLog {...props} currentRunActive />);
	await act(async () => {
		await vi.advanceTimersByTimeAsync(1_000);
	});
	expect(activity.connections()).toBe(1);
	expect(apiFetch).toHaveBeenCalledTimes(count + 1);
	await act(async () => {
		await vi.advanceTimersByTimeAsync(10);
	});
	expect(screen.getAllByRole("row")).toHaveLength(3);
});
it.each([
	"uploads",
	"raw",
])("freezes receipt and paging until both disclosures close (%s first)", async (first) => {
	const initial = {
		...page,
		rows: [
			{
				...receipt("outlier", 2),
				uploadOutliers: [{ durationMs: 1780, segmentOutputPath: "slow/a.m4s" }],
			},
		],
	};
	apiFetch.mockResolvedValue(initial);
	const view = renderWithQuery(<PushHeartbeatLog {...props} />);
	const uploads = await screen.findByText("Slow uploads (1)");
	const raw = screen.getByText("Details", { selector: "summary" });
	const user = userEvent.setup();
	await user.click(uploads);
	await screen.findByText("Inspecting · refresh paused");
	expect(screen.queryByText(/"incomingBitrate"/)).not.toBeInTheDocument();
	await user.click(raw);
	await screen.findByText(/"incomingBitrate"/);

	// A receipt already in flight may evict the displayed row and its cursor.
	await act(async () => {
		view.client.setQueriesData(
			{ queryKey: ["live-run-heartbeat-receipts"] },
			{ run: page.run, rows: [receipt("newest", 5)] },
		);
	});
	await user.click(first === "uploads" ? uploads : raw);
	await waitFor(() =>
		expect(raw.closest("details")?.open).toBe(first === "uploads"),
	);
	expect(screen.getByText("Inspecting · refresh paused")).toBeInTheDocument();
	expect(
		screen.getByRole("button", { name: "Older receipts" }),
	).toBeInTheDocument();
	expect(screen.getByText("2026-09-07T00:00:02.123Z")).toBeVisible();
	await user.click(first === "uploads" ? raw : uploads);
	expect(await screen.findByText("2026-09-07T00:00:05.123Z")).toBeVisible();
	expect(screen.queryByRole("button", { name: "Older receipts" })).toBeNull();
	expect(screen.getByText("Auto-refreshing")).toBeInTheDocument();
});
