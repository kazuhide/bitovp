import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { EMPTY_MOQ_VIDEO_STATISTICS } from "@/lib/moq-player/video-statistics";
import { renderLocalized } from "@/test/render";
import {
	MoqContinuityIndicator,
	MoqPlayerStatistics,
} from "./moq-player-statistics";

describe("MoQ playback details", () => {
	it("retains rendering source without inventing decoder counters", () => {
		renderLocalized(
			<MoqPlayerStatistics
				configuration={null}
				statistics={{
					...EMPTY_MOQ_VIDEO_STATISTICS,
					renderingSource: "canvas",
				}}
			/>,
		);
		expect(
			screen.getByText("Rendering source").nextElementSibling,
		).toHaveTextContent("Canvas (video-only capture)");
		expect(screen.queryByText("Decoded frames")).toBeNull();
	});

	it("keeps measured zero counters and leaves configuration collapsed", () => {
		const { container } = renderLocalized(
			<MoqPlayerStatistics
				configuration={{
					namespace: "original",
					catalogTrackName: "catalog",
					draftVersion: 16,
					mediaTypes: ["audio", "video"],
				}}
				statistics={{ ...EMPTY_MOQ_VIDEO_STATISTICS, droppedFrames: 0 }}
			/>,
		);
		expect(
			screen.getByText("Dropped frames").nextElementSibling,
		).toHaveTextContent("0");
		expect(screen.getByText("Configured namespace")).not.toBeVisible();
		expect(container.querySelectorAll("details[open]")).toHaveLength(0);
	});

	it("omits the details when there is nothing to show", () => {
		const { container } = renderLocalized(
			<MoqPlayerStatistics
				configuration={null}
				statistics={EMPTY_MOQ_VIDEO_STATISTICS}
			/>,
		);
		expect(container.querySelector("dl")).toBeNull();
		expect(container.querySelector("details")).toBeNull();
	});
});

it("compares known endpoint settings while leaving ALPN and forwarded media unmeasured", () => {
	renderLocalized(
		<MoqPlayerStatistics
			configuration={{
				namespace: "test",
				catalogTrackName: "catalog",
				draftVersion: 18,
				mediaTypes: ["audio", "video"],
			}}
			relay={{
				provider: "cloudflare",
				endpointOrigin: "https://draft-16.cloudflare.mediaoverquic.com",
				configuredRelayId: "a".repeat(32),
				tokenExpiresAt: "2026-12-01T00:00:00Z",
				tokenOperations: ["subscribe"],
				metadataSource: "unverified-token-claims",
			}}
			statistics={EMPTY_MOQ_VIDEO_STATISTICS}
		/>,
	);
	expect(
		screen.getByText("Relay endpoint draft").nextElementSibling,
	).toHaveTextContent("16");
	expect(
		screen.getByText("Configured draft").nextElementSibling,
	).toHaveTextContent("18");
	expect(screen.getByText(/configured draft differs/)).toBeInTheDocument();
	expect(
		screen.getByText("Negotiated encoder ALPN").nextElementSibling,
	).toHaveTextContent("Unmeasured");
	expect(
		screen.getByText("Objects forwarded by relay").nextElementSibling,
	).toHaveTextContent("Unmeasured");
});
it.each([
	[null, "unknown"],
	[1_799_999, "observing"],
	[1_800_000, "reached"],
] as const)("uses the fresh duration, never the longest previous span (%s)", (currentMs, status) => {
	const { container } = renderLocalized(
		<MoqContinuityIndicator
			value={{
				currentMs,
				basis: currentMs === null ? null : "canvas",
				longestMs: 3_600_000,
				interruptions: 1,
			}}
		/>,
	);
	expect(container.querySelector("[data-moq-continuity]")).toHaveAttribute(
		"data-moq-continuity",
		status,
	);
	expect(Boolean(screen.queryByText("Observation target reached"))).toBe(
		status === "reached",
	);
	if (currentMs === null) expect(container).toHaveTextContent("Unmeasured");
	else expect(container).toHaveTextContent("Continuous Canvas changes");
});
