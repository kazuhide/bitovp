import type { VodClipWorkspaceView } from "@bitovp/core";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { renderWithQuery } from "@/test/render";
import { FinishedClips } from "./finished-clips";
import { VodClipWorkspace } from "./vod-clip-workspace";

const fetchPage = vi.hoisted(() => vi.fn());
vi.mock("@/components/providers", () => ({
	useDocumentOrganization: () => "00000000-0000-4000-8000-000000000001",
}));
vi.mock("@/lib/api", async (original) => ({
	...(await original<typeof import("@/lib/api")>()),
	apiFetch: fetchPage,
}));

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
): VodClipWorkspaceView {
	return {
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
				state: "FINISHED",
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
	};
}

it("retains current clips and lets the operator retry a failed earlier page", async () => {
	let earlierReads = 0;
	fetchPage.mockImplementation(async (url: string) => {
		const parsed = new URL(url, "https://test.invalid");
		if (!parsed.pathname.endsWith("/clip-analyses"))
			return { items: [], total: 0, offset: 0 };
		const before = parsed.searchParams.get("before");
		if (!before) return page(newestId, "Newest clip", newestId);
		expect(before).toBe(newestId);
		if (++earlierReads === 1)
			throw new ApiError(503, "Synthetic provider outage");
		return page(earlierId, "Earlier clip", null);
	});
	const user = userEvent.setup();
	renderWithQuery(<VodClipWorkspace contentId={contentId} />);
	await screen.findByText("Newest clip");
	await user.click(screen.getByRole("button", { name: "Show earlier clips" }));
	await waitFor(() => expect(earlierReads).toBe(1));
	expect(
		await screen.findByText("Earlier clips could not be loaded."),
	).toBeVisible();
	expect(screen.getByText("Newest clip")).toBeVisible();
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
	fetchPage.mockImplementation(async (url: string) => {
		const parsed = new URL(url, "https://test.invalid");
		if (!parsed.pathname.endsWith("/clip-analyses"))
			return { items: [], total: 0, offset: 0 };
		switch (parsed.searchParams.get("before")) {
			case null:
				return page(newestId, newestTitle, newestId);
			case newestId:
				if (refreshUnavailable) {
					failedAttempts += 1;
					throw new ApiError(503, "Synthetic refresh outage");
				}
				return page(earlierId, "Earlier clip", earlierId);
			case earlierId:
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
	expect(
		screen.getByRole("button", { name: "Show earlier clips" }),
	).toBeEnabled();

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
});

it.each(
	views,
)("withdraws cached clips when access is denied in $name, even if retry reports an outage", async ({
	element,
}) => {
	let revoking = false;
	let deniedAttempts = 0;
	fetchPage.mockImplementation(async (url: string) => {
		const parsed = new URL(url, "https://test.invalid");
		if (!parsed.pathname.endsWith("/clip-analyses"))
			return { items: [], total: 0, offset: 0 };
		if (revoking) {
			deniedAttempts += 1;
			throw new ApiError(deniedAttempts === 1 ? 403 : 503, "Synthetic failure");
		}
		return page(newestId, "Previously authorized clip", newestId);
	});
	const view = renderWithQuery(null);
	view.client.setQueryDefaults(historyKey, { retry: 1, retryDelay: 0 });
	view.rerender(element);
	await screen.findByText("Previously authorized clip");
	revoking = true;
	view.rerender(null);
	view.rerender(element);
	await waitFor(() => {
		expect(deniedAttempts).toBe(2);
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
