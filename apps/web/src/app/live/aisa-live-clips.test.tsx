import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { renderWithQuery } from "@/test/render";
import { AisaLiveClips, useAisaLiveClipsAvailability } from "./aisa-live-clips";

const { fetch, session } = vi.hoisted(() => ({
	fetch: vi.fn(),
	session: vi.fn(),
}));
vi.mock("@/lib/api", async (original) => ({
	...(await original<typeof import("@/lib/api")>()),
	apiFetch: fetch,
}));
vi.mock("@/lib/auth/use-session", () => ({ useSession: session }));

const organizationId = "11111111-1111-4111-8111-111111111111";
const run = {
	analysisId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
	encodingId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
	bitmovinAccountId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
};
const list = {
	offset: 0,
	totalCount: 1,
	limit: 25,
	items: [
		{
			analysisId: run.analysisId,
			clipId: "clip-proof",
			initialRenderId: "render-proof",
			compositionId: "composition-proof",
			compositionRevision: 6,
			summary: "Verified highlight",
			renderStatus: "FINISHED",
		},
	],
};
const source = { startInSeconds: 3, anchorInSeconds: 3, endInSeconds: 12 };
const detail = {
	analysisId: run.analysisId,
	clipId: "clip-proof",
	renderId: "render-proof",
	status: "FINISHED",
	mediaReady: true,
	durationInSeconds: 9,
	sourceAvailability: "available",
	sourceRanges: [source],
};

beforeEach(() => {
	session.mockReturnValue({
		status: "success",
		data: {
			configured: true,
			mode: "users",
			authenticated: true,
			organizationId,
		},
	});
	fetch.mockReset();
	fetch.mockImplementation((url: string) =>
		Promise.resolve(url.includes("/renders/") ? detail : list),
	);
});

describe("Live clips display", () => {
	it("uses the proven first page for tab availability and the same-origin exact render for playback", async () => {
		const onOpenSource = vi.fn();
		function Tabs() {
			const available = useAisaLiveClipsAvailability(run);
			return available ? (
				<AisaLiveClips
					{...run}
					canOpenSource={() => true}
					onOpenSource={onOpenSource}
				/>
			) : null;
		}
		const view = renderWithQuery(<Tabs />);
		const button = await screen.findByRole("button", {
			name: "Open source moment",
		});
		fireEvent.click(button);
		expect(onOpenSource).toHaveBeenCalledWith(source);
		const video = view.container.querySelector("video");
		expect(video?.getAttribute("src")).toMatch(
			/^\/api\/live\/analyses\/[^/]+\/clips\/clip-proof\/renders\/render-proof\/media\?/,
		);
		expect(video?.getAttribute("src")).toContain(
			`expectedOrganizationId=${organizationId}`,
		);
		expect(
			screen.getByRole("link", { name: "Download" }).getAttribute("href"),
		).toContain("download=1");
		expect(
			fetch.mock.calls.filter(([url]) => !String(url).includes("/renders/")),
		).toHaveLength(1);
	});

	it("keeps source navigation unavailable for a known clip whose source range has not been proven playable", async () => {
		const view = renderWithQuery(
			<AisaLiveClips
				{...run}
				canOpenSource={() => false}
				onOpenSource={vi.fn()}
			/>,
		);
		await waitFor(() =>
			expect(view.container.querySelector("video")).not.toBeNull(),
		);
		expect(
			screen.queryByRole("button", { name: "Open source moment" }),
		).not.toBeInTheDocument();
	});

	it("shows a supported empty list without issuing a render lookup", async () => {
		fetch.mockResolvedValueOnce({ ...list, totalCount: 0, items: [] });
		function Tabs() {
			return useAisaLiveClipsAvailability(run) ? (
				<AisaLiveClips {...run} />
			) : null;
		}
		renderWithQuery(<Tabs />);
		expect(await screen.findByText("No vertical clips yet.")).toBeVisible();
		expect(fetch).toHaveBeenCalledOnce();
	});

	it("can manually retry a finished render whose playback media is not ready", async () => {
		let mediaReady = false;
		fetch.mockImplementation(async (url: string) =>
			url.includes("/renders/") ? { ...detail, mediaReady } : list,
		);
		const view = renderWithQuery(<AisaLiveClips {...run} />);
		expect(await screen.findByText("Clip playback unavailable")).toBeVisible();
		expect(view.container.querySelector("video")).toBeNull();
		mediaReady = true;
		fireEvent.click(screen.getByRole("button", { name: "Retry playback" }));
		expect(await screen.findByRole("link", { name: "Download" })).toBeVisible();
		expect(view.container.querySelector("video")).not.toBeNull();
	});

	it("refreshes a finished render automatically while its media is not ready", async () => {
		vi.useFakeTimers();
		try {
			let mediaReady = false;
			const details = vi.fn(async () => ({ ...detail, mediaReady }));
			fetch.mockImplementation(async (url: string) =>
				url.includes("/renders/") ? details() : list,
			);
			renderWithQuery(<AisaLiveClips {...run} />);
			await act(() => vi.advanceTimersByTimeAsync(10));
			await act(() => vi.advanceTimersByTimeAsync(10));
			expect(screen.getByText("Clip playback unavailable")).toBeVisible();
			expect(details).toHaveBeenCalledOnce();
			mediaReady = true;
			await act(() => vi.advanceTimersByTimeAsync(5_100));
			expect(screen.getByRole("link", { name: "Download" })).toBeVisible();
			expect(details).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps the finished video mounted and retries an unverified source revision", async () => {
		vi.useFakeTimers();
		try {
			const details = vi
				.fn(async () => detail)
				.mockResolvedValueOnce({
					...detail,
					sourceAvailability: "pending",
					sourceRanges: [],
				});
			fetch.mockImplementation(async (url: string) =>
				url.includes("/renders/") ? details() : list,
			);
			const view = renderWithQuery(
				<AisaLiveClips
					{...run}
					canOpenSource={() => true}
					onOpenSource={vi.fn()}
				/>,
			);
			await act(() => vi.advanceTimersByTimeAsync(10));
			await act(() => vi.advanceTimersByTimeAsync(10));
			const video = view.container.querySelector("video");
			expect(video).not.toBeNull();
			expect(
				screen.queryByRole("button", { name: "Open source moment" }),
			).toBeNull();
			await act(() => vi.advanceTimersByTimeAsync(5_100));
			expect(view.container.querySelector("video")).toBe(video);
			expect(
				screen.getByRole("button", { name: "Open source moment" }),
			).toBeVisible();
			await act(() => vi.advanceTimersByTimeAsync(5_100));
			expect(details).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		["expired", "Playback expired"],
		["missing", "Clip playback unavailable"],
		["failed", "Render failed"],
	])("stops polling and withholds playback for the %s render state", async (reason, label) => {
		vi.useFakeTimers();
		try {
			const details = vi.fn(async () => {
				if (reason === "missing") throw new ApiError(404, "Not found");
				return {
					...detail,
					mediaReady: false,
					...(reason === "expired"
						? { availableUntil: "2025-01-01T00:00:00.000Z" }
						: { status: "ERROR" }),
				};
			});
			fetch.mockImplementation(async (url: string) =>
				url.includes("/renders/") ? details() : list,
			);
			const view = renderWithQuery(<AisaLiveClips {...run} />);
			await act(() => vi.advanceTimersByTimeAsync(10));
			await act(() => vi.advanceTimersByTimeAsync(10));
			await act(() => vi.advanceTimersByTimeAsync(5_100));
			expect(screen.getByText(label)).toBeVisible();
			expect(details).toHaveBeenCalledOnce();
			expect(view.container.querySelector("video")).toBeNull();
			expect(
				screen.queryByRole("button", { name: "Retry playback" }),
			).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});
});
