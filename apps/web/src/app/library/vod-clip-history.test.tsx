import type { VodClipWorkspaceView } from "@bitovp/core";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { renderWithQuery } from "@/test/render";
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
