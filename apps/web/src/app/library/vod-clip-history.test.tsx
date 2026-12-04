import type { VodClipState, VodClipWorkspaceView } from "@bitovp/core";
import {
	defaultScheduler,
	notifyManager,
	onlineManager,
} from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderWithQuery } from "@/test/render";
import { FinishedClips } from "./finished-clips";
import { VodClipWorkspace } from "./vod-clip-workspace";

const fetchPage = vi.fn();
vi.mock("@/components/providers", () => ({
	useDocumentOrganization: () => "00000000-0000-4000-8000-000000000001",
}));

beforeEach(() => {
	fetchPage.mockReset();
	vi.stubGlobal("fetch", fetchPage);
});

afterEach(() => vi.unstubAllGlobals());

const newestId = "00000000-0000-4000-8000-000000000002";
const earlierId = "00000000-0000-4000-8000-000000000003";
const contentId = "00000000-0000-4000-8000-000000000004";
const oldestId = "00000000-0000-4000-8000-000000000005";
const historyKey = [
	"vod-clips",
	"00000000-0000-4000-8000-000000000001",
	contentId,
];
const views = [
	{
		name: "the clip workspace",
		element: <VodClipWorkspace contentId={contentId} />,
	},
	{
		name: "the finished clips shelf",
		element: <FinishedClips contentId={contentId} showVodClips />,
	},
];

function page(
	id: string,
	title: string,
	nextCursor: string | null,
	state: VodClipState = "FINISHED",
): Response {
	return Response.json({
		method: "LOCAL",
		settingsVersion: null,
		providerEnabled: true,
		contentRevision: 1,
		sourceName: null,
		outputPath: null,
		canPrepare: false,
		canGenerate: false,
		currentAnalysisId: null,
		nextCursor,
		receipts: [
			{
				id,
				kind: "CLIP",
				state,
				createdAt: "2026-12-03T00:00:00.000Z",
				analysisTaskId: null,
				renders: [
					{
						clipId: id,
						renderId: id,
						title,
						kind: "INITIAL",
						mediaUrl: "/media",
						downloadUrl: "/download",
					},
				],
			},
		],
	} satisfies VodClipWorkspaceView);
}

const localDrafts = () => Response.json({ items: [], total: 0, offset: 0 });
const failure = (status: number) => new Response(null, { status });

it("keeps saved clips available and stops progress polling while clipping is paused", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	fetchPage.mockImplementation(async (url: string) => {
		if (!url.includes("/clip-analyses")) return localDrafts();
		const saved: VodClipWorkspaceView = await page(
			newestId,
			"Saved trailer",
			null,
		).json();
		const pending: VodClipWorkspaceView = await page(
			earlierId,
			"Pending request",
			null,
			"WAITING_FOR_ANALYSIS",
		).json();
		return Response.json({
			...saved,
			providerEnabled: false,
			receipts: [
				...saved.receipts,
				...pending.receipts.map((receipt) => ({
					...receipt,
					kind: "ANALYSIS",
					renders: [],
				})),
			],
		});
	});
	const view = renderWithQuery(
		<FinishedClips contentId={contentId} showVodClips />,
	);
	try {
		expect(await screen.findByText("Saved trailer")).toBeVisible();
		expect(screen.getByRole("link", { name: "Download" })).toHaveAttribute(
			"href",
			"/download",
		);
		expect(screen.getByText("Paused in this release")).toBeVisible();
		await act(() => vi.advanceTimersByTimeAsync(10_100));
		expect(
			fetchPage.mock.calls.filter(([url]) => url.includes("/clip-analyses")),
		).toHaveLength(1);
	} finally {
		view.unmount();
		vi.useRealTimers();
	}
});

it("shows that an automatic clip is waiting for its analysis", async () => {
	fetchPage.mockImplementation(async (url: string) =>
		new URL(url, "https://test.invalid").pathname.endsWith("/clip-analyses")
			? page(newestId, "Automatic clip", null, "WAITING_FOR_ANALYSIS")
			: localDrafts(),
	);
	renderWithQuery(<VodClipWorkspace contentId={contentId} />);
	expect(await screen.findByText("Waiting for analysis")).toBeVisible();
});

it.each(
	views,
)("offers analysis downloads in $name without a generated clip", async ({
	element,
}) => {
	const metadataUrl = `/api/encoding-jobs/${newestId}/standalone-analysis/metadata?expectedOrganizationId=${historyKey[1]}`;
	fetchPage.mockImplementation(async (url: string) => {
		if (
			!new URL(url, "https://test.invalid").pathname.endsWith("/clip-analyses")
		)
			return localDrafts();
		const ledger = await page(newestId, "Analysis", null).json();
		return Response.json({
			...ledger,
			receipts: [
				{ ...ledger.receipts[0], kind: "ANALYSIS", metadataUrl, renders: [] },
			],
		});
	});
	renderWithQuery(element);
	expect(
		await screen.findByRole("link", { name: "Analysis JSON" }),
	).toHaveAttribute("href", metadataUrl);
});

it("retains current clips and lets the operator retry a failed earlier page", async () => {
	let unavailable = true;
	fetchPage.mockImplementation(async (url: string) => {
		const parsed = new URL(url, "https://test.invalid");
		if (!parsed.pathname.endsWith("/clip-analyses")) return localDrafts();
		const before = parsed.searchParams.get("before");
		if (!before) return page(newestId, "Newest clip", newestId);
		expect(before).toBe(newestId);
		if (unavailable) return failure(503);
		return page(earlierId, "Earlier clip", null);
	});
	const user = userEvent.setup();
	const view = renderWithQuery(null);
	view.client.setQueryDefaults(historyKey, { retryDelay: 0 });
	view.rerender(<VodClipWorkspace contentId={contentId} />);
	await screen.findByText("Newest clip");
	await user.click(screen.getByRole("button", { name: "Show earlier clips" }));
	expect(
		await screen.findByText("Earlier clips could not be loaded."),
	).toBeVisible();
	expect(screen.getByText("Newest clip")).toBeVisible();
	unavailable = false;
	await user.click(screen.getByRole("button", { name: "Show earlier clips" }));
	expect(await screen.findByText("Earlier clip")).toBeVisible();
	expect(screen.getByText("Newest clip")).toBeVisible();
});

it.each(
	views,
)("keeps two cached pages during a failed refresh in $name and recovers", async ({
	element,
}) => {
	const user = userEvent.setup();
	let refreshUnavailable = false;
	let newestTitle = "Newest clip";
	let failedAttempts = 0;
	let oldestReads = 0;
	fetchPage.mockImplementation(async (url: string) => {
		const parsed = new URL(url, "https://test.invalid");
		if (!parsed.pathname.endsWith("/clip-analyses")) return localDrafts();
		switch (parsed.searchParams.get("before")) {
			case null:
				return page(newestId, newestTitle, newestId);
			case newestId:
				if (refreshUnavailable) {
					failedAttempts += 1;
					return failure(503);
				}
				return page(earlierId, "Earlier clip", earlierId);
			case earlierId:
				oldestReads += 1;
				return page(oldestId, "Oldest clip", null);
			default:
				throw new Error("Unexpected history cursor");
		}
	});
	const view = renderWithQuery(null);
	view.client.setQueryDefaults(historyKey, { retry: 1, retryDelay: 0 });
	view.rerender(element);
	await screen.findByText("Newest clip");
	await user.click(screen.getByRole("button", { name: "Show earlier clips" }));
	await screen.findByText("Earlier clip");

	refreshUnavailable = true;
	newestTitle = "Updated newest clip";
	view.rerender(null);
	view.rerender(element);
	await waitFor(() => {
		expect(failedAttempts).toBe(2);
		expect(view.client.getQueryState(historyKey)?.status).toBe("error");
	});
	expect(
		await screen.findByText("Clips could not be refreshed."),
	).toBeVisible();
	expect(screen.getByText("Newest clip")).toBeVisible();
	expect(screen.getByText("Earlier clip")).toBeVisible();
	const older = screen.getByRole("button", { name: "Show earlier clips" });
	expect(older).toBeDisabled();
	await user.click(older);
	expect(oldestReads).toBe(0);

	refreshUnavailable = false;
	await user.click(screen.getByRole("button", { name: "Refresh" }));
	expect(await screen.findByText("Updated newest clip")).toBeVisible();
	await waitFor(() => {
		expect(screen.queryByText("Clips could not be refreshed.")).toBeNull();
		expect(view.client.getQueryState(historyKey)?.status).toBe("success");
	});
	expect(screen.getByText("Earlier clip")).toBeVisible();
	await user.click(screen.getByRole("button", { name: "Show earlier clips" }));
	expect(await screen.findByText("Oldest clip")).toBeVisible();
	expect(oldestReads).toBe(1);
});

it.each(
	views.flatMap((view) => [
		{ ...view, scenario: "while offline", delayRender: false },
		{ ...view, scenario: "before the reconnect render", delayRender: true },
	]),
)("blocks earlier pages $scenario in $name", async ({
	element,
	delayRender,
}) => {
	let refreshUnavailable = false;
	let failedAttempts = 0;
	let oldestReads = 0;
	fetchPage.mockImplementation(async (url: string) => {
		const parsed = new URL(url, "https://test.invalid");
		if (!parsed.pathname.endsWith("/clip-analyses")) return localDrafts();
		switch (parsed.searchParams.get("before")) {
			case newestId:
				if (refreshUnavailable) {
					failedAttempts += 1;
					return failure(503);
				}
				return page(earlierId, "Earlier clip", earlierId);
			case earlierId:
				oldestReads += 1;
				return page(oldestId, "Oldest clip", null);
			default:
				return page(newestId, "Newest clip", newestId, "RUNNING");
		}
	});
	const user = userEvent.setup();
	const view = renderWithQuery(null);
	view.client.setQueryDefaults(historyKey, {
		retryDelay: () => {
			if (failedAttempts === 1) onlineManager.setOnline(false);
			return 0;
		},
	});
	view.rerender(element);
	await screen.findByText("Newest clip");
	await user.click(screen.getByRole("button", { name: "Show earlier clips" }));
	await screen.findByText("Earlier clip");
	const older = screen.getByRole("button", { name: "Show earlier clips" });

	const deferredNotifications: Array<() => void> = [];
	if (delayRender)
		notifyManager.setScheduler((notify) => deferredNotifications.push(notify));
	try {
		refreshUnavailable = true;
		const refreshed = view.client.refetchQueries({
			queryKey: historyKey,
			exact: true,
		});
		await waitFor(() =>
			expect(view.client.getQueryState(historyKey)?.fetchStatus).toBe("paused"),
		);
		expect(failedAttempts).toBe(1);
		if (!delayRender) await waitFor(() => expect(older).toBeDisabled());

		act(() => onlineManager.setOnline(true));
		await refreshed;
		expect(failedAttempts).toBe(2);
		expect(view.client.getQueryState(historyKey)?.status).toBe("error");
		if (delayRender) expect(older).toBeEnabled();
		fireEvent.click(older);
		expect(oldestReads).toBe(0);
		expect(view.client.getQueryState(historyKey)).toMatchObject({
			fetchStatus: "idle",
			status: "error",
		});
	} finally {
		notifyManager.setScheduler(defaultScheduler);
		act(() => {
			onlineManager.setOnline(true);
			for (const notify of deferredNotifications) notify();
		});
	}

	expect(
		await screen.findByText("Clips could not be refreshed."),
	).toBeVisible();
	expect(screen.getByText("Earlier clip")).toBeVisible();
	refreshUnavailable = false;
	await user.click(screen.getByRole("button", { name: "Refresh" }));
	await waitFor(() => expect(older).toBeEnabled());
	await user.click(older);
	expect(await screen.findByText("Oldest clip")).toBeVisible();
	expect(oldestReads).toBe(1);
});

it.each(
	views,
)("withdraws cached clips after a denial in $name and keeps them hidden if a fresh read fails", async ({
	element,
}) => {
	let revoking = false;
	let deniedAttempts = 0;
	fetchPage.mockImplementation(async (url: string) => {
		const parsed = new URL(url, "https://test.invalid");
		if (!parsed.pathname.endsWith("/clip-analyses")) return localDrafts();
		if (revoking) {
			deniedAttempts += 1;
			return failure(deniedAttempts === 1 ? 403 : 503);
		}
		return page(newestId, "Previously authorized clip", newestId);
	});
	const view = renderWithQuery(null);
	view.client.setQueryDefaults(historyKey, { retry: 1, retryDelay: 0 });
	const user = userEvent.setup();
	view.rerender(element);
	await screen.findByText("Previously authorized clip");
	revoking = true;
	view.rerender(null);
	view.rerender(element);
	expect(
		await screen.findByText("Clip history could not be loaded."),
	).toBeVisible();
	expect(deniedAttempts).toBe(1);
	await user.click(screen.getByRole("button", { name: "Refresh" }));
	await waitFor(() => {
		expect(deniedAttempts).toBe(3);
		expect(view.client.getQueryState(historyKey)?.status).toBe("error");
	});
	expect(
		await screen.findByText("Clip history could not be loaded."),
	).toBeVisible();
	expect(screen.queryByText("Previously authorized clip")).toBeNull();
	expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
	expect(
		screen.queryByRole("button", { name: "Show earlier clips" }),
	).toBeNull();
	expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
});

it.each(
	views,
)("retains a denial in $name when leaving during its response body", async ({
	element,
}) => {
	const deniedSignals: AbortSignal[] = [];
	let phase: "initial" | "deny" | "unavailable" = "initial";
	let outages = 0;
	fetchPage.mockImplementation(async (url: string, init?: RequestInit) => {
		const parsed = new URL(url, "https://test.invalid");
		if (!parsed.pathname.endsWith("/clip-analyses")) return localDrafts();
		if (phase === "unavailable") {
			outages += 1;
			return failure(503);
		}
		if (!parsed.searchParams.has("before"))
			return page(newestId, "Previously authorized clip", newestId);
		if (phase === "initial")
			return page(earlierId, "Previously authorized earlier clip", null);
		const signal = init?.signal;
		if (!signal) throw new Error("History request has no cancellation signal");
		const response = failure(403);
		vi.spyOn(response, "json").mockImplementation(
			() =>
				new Promise((_resolve, reject) => {
					deniedSignals.push(signal);
					signal.addEventListener("abort", () => reject(signal.reason), {
						once: true,
					});
				}),
		);
		return response;
	});
	const user = userEvent.setup();
	const view = renderWithQuery(null);
	view.client.setQueryDefaults(historyKey, { retry: 1, retryDelay: 0 });
	view.rerender(element);
	await screen.findByText("Previously authorized clip");
	await user.click(screen.getByRole("button", { name: "Show earlier clips" }));
	await screen.findByText("Previously authorized earlier clip");

	phase = "deny";
	view.rerender(null);
	view.rerender(element);
	await waitFor(() => expect(deniedSignals).toHaveLength(1));
	phase = "unavailable";
	view.rerender(null);
	expect(deniedSignals[0]?.aborted).toBe(true);
	view.rerender(element);
	await waitFor(() => {
		expect(outages).toBe(2);
		expect(view.client.getQueryState(historyKey)?.status).toBe("error");
	});
	expect(screen.queryByText("Previously authorized clip")).toBeNull();
	expect(screen.queryByText("Previously authorized earlier clip")).toBeNull();
	expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
	expect(
		await screen.findByText("Clip history could not be loaded."),
	).toBeVisible();
});

it.each(
	views,
)("never retries a refused cursor or restores its old pages in $name", async ({
	element,
}) => {
	let requestsForOldest = 0;
	fetchPage.mockImplementation(async (url: string) => {
		const parsed = new URL(url, "https://test.invalid");
		if (!parsed.pathname.endsWith("/clip-analyses")) return localDrafts();
		switch (parsed.searchParams.get("before")) {
			case newestId:
				return page(earlierId, "Earlier clip", earlierId);
			case earlierId:
				requestsForOldest += 1;
				return requestsForOldest === 1
					? failure(403)
					: page(oldestId, "Oldest clip", null);
			default:
				return page(newestId, "Newest clip", newestId);
		}
	});
	const user = userEvent.setup();
	const view = renderWithQuery(null);
	view.client.setQueryDefaults(historyKey, { retry: 1, retryDelay: 0 });
	view.rerender(element);
	await screen.findByText("Newest clip");
	await user.click(screen.getByRole("button", { name: "Show earlier clips" }));
	await screen.findByText("Earlier clip");
	await user.click(screen.getByRole("button", { name: "Show earlier clips" }));
	await waitFor(() =>
		expect(view.client.getQueryState(historyKey)?.fetchStatus).toBe("idle"),
	);
	expect(requestsForOldest).toBe(1);
	expect(screen.queryByText("Newest clip")).toBeNull();
	expect(screen.queryByText("Earlier clip")).toBeNull();
	expect(screen.queryByText("Oldest clip")).toBeNull();
	expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
	expect(
		await screen.findByText("Clip history could not be loaded."),
	).toBeVisible();
});

it("keeps a newer verified history when a cancelled request's denial arrives late", async () => {
	const oldRequest = Promise.withResolvers<Response>();
	const oldSignals: AbortSignal[] = [];
	let holdOldRequest = false;
	fetchPage.mockImplementation(async (url: string, init?: RequestInit) => {
		if (
			!new URL(url, "https://test.invalid").pathname.endsWith("/clip-analyses")
		)
			return localDrafts();
		if (holdOldRequest) {
			const signal = init?.signal;
			if (!signal)
				throw new Error("History request has no cancellation signal");
			oldSignals.push(signal);
			return oldRequest.promise;
		}
		return page(newestId, "Verified clip", null);
	});
	const element = <VodClipWorkspace contentId={contentId} />;
	const view = renderWithQuery(element);
	expect(await screen.findByText("Verified clip")).toBeVisible();
	const data = view.client.getQueryData(historyKey);
	const updateCount = view.client.getQueryState(historyKey)?.dataUpdateCount;
	holdOldRequest = true;
	view.rerender(null);
	view.rerender(element);
	await waitFor(() => expect(oldSignals).toHaveLength(1));
	holdOldRequest = false;
	view.rerender(null);
	expect(oldSignals[0]?.aborted).toBe(true);
	view.rerender(element);
	await waitFor(() =>
		expect(view.client.getQueryState(historyKey)?.dataUpdateCount).toBe(
			(updateCount ?? 0) + 1,
		),
	);
	// Structural sharing reused the same object for the newer successful read.
	expect(view.client.getQueryData(historyKey)).toBe(data);

	const lateDenial = failure(403);
	const readLateBody = vi.spyOn(lateDenial, "json");
	oldRequest.resolve(lateDenial);
	await waitFor(() => expect(readLateBody).toHaveBeenCalledOnce());
	expect(view.client.getQueryData(historyKey)).toBe(data);
	expect(screen.getByText("Verified clip")).toBeVisible();
});
