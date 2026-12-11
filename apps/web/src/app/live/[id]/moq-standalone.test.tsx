import { act, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { testActivityStream } from "@/test/activity-stream";
import { renderWithQuery } from "@/test/render";
import { MoqStandalone } from "./moq-standalone";

const mocks = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/lib/api", () => ({ apiFetch: mocks.api }));
vi.mock("./moq-player-preview", () => ({
	MoqPlayerPreview: (props: { runId: string; active: boolean }) => (
		<div data-testid="shared-moq" data-active={String(props.active)}>
			{props.runId}
		</div>
	),
}));
const CHANNEL = "00000000-0000-4000-8000-000000000001";
const RUN = "00000000-0000-4000-8000-000000000002";
beforeEach(() => vi.resetAllMocks());
describe("standalone shared MoQ player", () => {
	it("reuses the player for the exact current run and links back to its Live job", async () => {
		mocks.api.mockResolvedValue({
			status: "RUNNING",
			currentRun: { id: RUN, status: "RUNNING" },
		});
		renderWithQuery(<MoqStandalone channelId={CHANNEL} runId={RUN} />);
		await waitFor(() =>
			expect(screen.getByTestId("shared-moq")).toHaveAttribute(
				"data-active",
				"true",
			),
		);
		expect(
			screen.getByRole("link", { name: "Back to Live channel" }),
		).toHaveAttribute("href", `/live/${CHANNEL}`);
		expect(mocks.api).toHaveBeenCalledWith(`/api/live-channels/${CHANNEL}`);
	});
	it("disables playback when the selected run is no longer current", async () => {
		mocks.api.mockResolvedValue({
			status: "RUNNING",
			currentRun: { id: "other-run", status: "RUNNING" },
		});
		renderWithQuery(<MoqStandalone channelId={CHANNEL} runId={RUN} />);
		expect(await screen.findByTestId("shared-moq")).toHaveAttribute(
			"data-active",
			"false",
		);
	});
	it("closes the activity stream after a committed stop and keeps the final run snapshot", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		mocks.api.mockResolvedValue({
			status: "RUNNING",
			currentRun: { id: RUN, status: "RUNNING" },
		});
		const view = renderWithQuery(
			<MoqStandalone channelId={CHANNEL} runId={RUN} />,
		);
		const activity = testActivityStream(view.client);
		try {
			await act(() => vi.advanceTimersByTimeAsync(1_000));
			expect(activity.connections()).toBe(1);
			expect(screen.getByTestId("shared-moq")).toHaveAttribute(
				"data-active",
				"true",
			);
			mocks.api.mockResolvedValue({
				status: "STOPPED",
				currentRun: { id: RUN, status: "STOPPED" },
			});
			activity.send({
				area: "live",
				kind: "channel",
				channelId: CHANNEL,
				runId: RUN,
			});
			await act(() => vi.advanceTimersByTimeAsync(1_000));
			expect(screen.getByTestId("shared-moq")).toHaveAttribute(
				"data-active",
				"false",
			);
			expect(activity.connections()).toBe(0);
			const reads = mocks.api.mock.calls.length;
			await act(() => vi.advanceTimersByTimeAsync(120_000));
			expect(mocks.api).toHaveBeenCalledTimes(reads);
		} finally {
			activity.close();
			view.unmount();
			vi.useRealTimers();
		}
	});

	it("follows an external restart of a locally ended run and disconnects only on confirmed termination", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const locallyEnded = {
			id: RUN,
			status: "ERROR",
			endedAt: "2026-12-11T03:00:00.000Z",
			providerStatus: "RUNNING",
			providerTerminalAt: null,
		};
		mocks.api.mockResolvedValue({
			status: "ERROR",
			currentRun: locallyEnded,
		});
		const view = renderWithQuery(
			<MoqStandalone channelId={CHANNEL} runId={RUN} />,
		);
		const activity = testActivityStream(view.client);
		const changed = {
			area: "live",
			kind: "channel",
			channelId: CHANNEL,
			runId: RUN,
		};
		try {
			await act(() => vi.advanceTimersByTimeAsync(1_000));
			expect(screen.getByTestId("shared-moq")).toHaveAttribute(
				"data-active",
				"false",
			);
			expect(activity.connections()).toBe(1);
			const reads = mocks.api.mock.calls.length;
			await act(() => vi.advanceTimersByTimeAsync(120_000));
			expect(mocks.api).toHaveBeenCalledTimes(reads);
			// Restart admission changes the channel before touching the run.
			mocks.api.mockResolvedValue({
				status: "PROVISIONING",
				currentRun: locallyEnded,
			});
			activity.send({ area: "live", kind: "channel", channelId: CHANNEL });
			await act(() => vi.advanceTimersByTimeAsync(1_000));
			expect(activity.connections()).toBe(1);
			expect(screen.getByTestId("shared-moq")).toHaveAttribute(
				"data-active",
				"false",
			);
			mocks.api.mockResolvedValue({
				status: "RUNNING",
				currentRun: { id: RUN, status: "RUNNING", endedAt: null },
			});
			activity.send(changed);
			await act(() => vi.advanceTimersByTimeAsync(1_000));
			expect(activity.connections()).toBe(1);
			expect(screen.getByTestId("shared-moq")).toHaveAttribute(
				"data-active",
				"true",
			);
			// Old provider snapshots may record a terminal word without a close timestamp.
			mocks.api.mockResolvedValue({
				status: "ERROR",
				currentRun: {
					id: RUN,
					status: "ERROR",
					endedAt: "2026-12-11T04:00:00.000Z",
					providerStatus: "FINISHED",
				},
			});
			activity.send(changed);
			await act(() => vi.advanceTimersByTimeAsync(1_000));
			expect(screen.getByTestId("shared-moq")).toHaveAttribute(
				"data-active",
				"false",
			);
			expect(activity.connections()).toBe(0);
		} finally {
			activity.close();
			view.unmount();
			vi.useRealTimers();
		}
	});

	it("shows only a fixed error when run status cannot be read", async () => {
		mocks.api.mockRejectedValue(
			new Error("https://private.example/SYNTHETIC_TOKEN"),
		);
		renderWithQuery(<MoqStandalone channelId={CHANNEL} runId={RUN} />);
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"MoQ playback unavailable",
		);
		expect(document.body.innerHTML).not.toContain("SYNTHETIC_TOKEN");
	});
});
