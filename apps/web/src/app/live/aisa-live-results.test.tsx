import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AisaResultSnapshot } from "@/lib/aisa-live/contracts";
import type { AisaRecordingTimeline } from "@/lib/aisa-live/recording-timeline";
import { renderWithQuery } from "@/test/render";
import { AisaLiveResults } from "./aisa-live-results";

const { fetchClip, readRecording } = vi.hoisted(() => ({
	fetchClip: vi.fn(),
	readRecording: vi.fn(),
}));
vi.mock("@/lib/api", async (original) => ({
	...(await original<typeof import("@/lib/api")>()),
	apiFetch: fetchClip,
}));
vi.mock("@/lib/aisa-live/recording-timeline", () => ({
	readAisaRecordingTimeline: readRecording,
}));
vi.mock("@/lib/auth/use-session", () => ({
	useSession: () => ({
		status: "success",
		data: {
			configured: true,
			authenticated: true,
			mode: "users",
			organizationId: "00000000-0000-4000-8000-000000000001",
		},
	}),
}));
vi.mock("./aisa-live-player", () => ({
	AisaMomentPreview: ({ moment }: { moment: { id: string } }) => (
		<div data-testid="recording-player" data-moment={moment.id} />
	),
}));

beforeEach(() => {
	fetchClip
		.mockReset()
		.mockResolvedValue({ items: [], offset: 0, totalCount: 0 });
	readRecording.mockReset();
});

const snapshot: AisaResultSnapshot = {
	analysisId: "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb",
	encodingId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
	sequence: 1,
	producedAt: "2026-11-07T00:00:00Z",
	mediaTimeOriginUnixMs: 1794009600000,
	isFinal: true,
	analyzedStartTimeSeconds: 0,
	analyzedEndTimeSeconds: 20,
	metadata: { version: "synthetic", disclaimer: "Synthetic fixture" },
	sourceGaps: [],
	observations: [],
	keyMoments: [],
};
const props = {
	accountId: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa",
	analysisId: snapshot.analysisId,
	encodingId: snapshot.encodingId,
	failed: false,
	acceptedSnapshot: snapshot,
};

describe("key moment result presentation", () => {
	it("preserves the standalone heading and visible snapshot diagnostics by default", () => {
		const rendered = renderWithQuery(<AisaLiveResults {...props} />);
		expect(screen.getByRole("heading", { name: "Key moments" })).toBeVisible();
		expect(screen.getByText("Snapshot 1")).toBeVisible();
		expect(screen.getByText("Analyzed: 0–20 s")).toBeVisible();
		expect(rendered.container.querySelector("details")).toBeNull();
	});

	it("embeds without another heading and groups technical metadata in a closed disclosure", () => {
		const rendered = renderWithQuery(
			<AisaLiveResults
				{...props}
				embedded
				technicalDetails={<p>Bound analysis metadata</p>}
			/>,
		);
		expect(screen.queryByRole("heading")).not.toBeInTheDocument();
		expect(screen.getByText("Final result")).toBeVisible();
		const disclosure = rendered.container.querySelector("details");
		expect(disclosure).not.toHaveAttribute("open");
		expect(
			screen.getByText("Analysis details", { selector: "summary" }),
		).toBeVisible();
		for (const text of [
			"Bound analysis metadata",
			"Snapshot 1",
			"Analyzed: 0–20 s",
		]) {
			expect(screen.getByText(text).closest("details")).toBe(disclosure);
			expect(screen.getByText(text)).not.toBeVisible();
		}
	});

	it("waits for a final snapshot after the analysis has finished", () => {
		const rendered = renderWithQuery(
			<AisaLiveResults
				{...props}
				embedded
				status="FINISHED"
				acceptedSnapshot={{ ...snapshot, isFinal: false }}
			/>,
		);
		const waiting = screen.getByText("Waiting for the final result.");
		expect(waiting).toBeVisible();
		expect(waiting).toHaveAttribute("role", "status");
		expect(screen.getByText("Results may still change")).toBeVisible();
		expect(screen.queryByText("Final result")).not.toBeInTheDocument();

		rendered.rerender(
			<AisaLiveResults
				{...props}
				embedded
				status="FINISHED"
				acceptedSnapshot={{ ...snapshot, sequence: 2 }}
			/>,
		);
		expect(screen.getByText("Final result")).toBeVisible();
		expect(
			screen.queryByText("Waiting for the final result."),
		).not.toBeInTheDocument();
	});

	it("keeps finality and retained-source errors outside the technical disclosure", () => {
		renderWithQuery(
			<AisaLiveResults {...props} embedded failed rejectedUpdate />,
		);
		expect(screen.getByText("Final result")).toBeVisible();
		for (const alert of screen.getAllByRole("alert")) {
			expect(alert).toBeVisible();
			expect(alert.closest("details")).toBeNull();
		}
		expect(screen.getAllByRole("alert")).toHaveLength(2);
	});
});

it.each([
	false,
	true,
])("opens a rendered clip's source when recording coverage arrives (timeline moments: %s)", async (hasMoment) => {
	const source = { startInSeconds: 4, anchorInSeconds: 4, endInSeconds: 9 };
	const moment = {
		id: "detected-moment",
		lastUpdatedSequence: 1,
		importanceLevel: 1,
		...source,
		observations: [],
		categories: [],
	};
	fetchClip.mockImplementation(async (url: string) =>
		url.includes("/renders/")
			? {
					analysisId: props.analysisId,
					clipId: "fixture-clip",
					renderId: "initial-render",
					status: "FINISHED",
					mediaReady: true,
					sourceRanges: [source],
				}
			: {
					offset: 0,
					totalCount: 1,
					items: [
						{
							analysisId: props.analysisId,
							clipId: "fixture-clip",
							initialRenderId: "initial-render",
							compositionId: "fixture-composition",
							compositionRevision: 1,
							summary: "Sample highlight",
							renderStatus: "FINISHED",
						},
					],
				},
	);
	const recording = Promise.withResolvers<AisaRecordingTimeline>();
	readRecording.mockReturnValue(recording.promise);
	const user = userEvent.setup();
	const view = renderWithQuery(
		<AisaLiveResults
			{...props}
			embedded
			acceptedSnapshot={{ ...snapshot, keyMoments: hasMoment ? [moment] : [] }}
		/>,
	);
	await user.click(await screen.findByRole("tab", { name: "Vertical clips" }));
	await screen.findByLabelText("Sample highlight", { selector: "video" });
	expect(
		screen.queryByRole("button", { name: "Open source moment" }),
	).toBeNull();
	expect(readRecording).toHaveBeenCalledTimes(1);
	recording.resolve({
		endList: true,
		fragments: [
			{
				programDateTime: snapshot.mediaTimeOriginUnixMs,
				start: 0,
				duration: 20,
			},
		],
	});
	await user.click(
		await screen.findByRole("button", { name: "Open source moment" }),
	);
	expect(screen.getByRole("tab", { name: "Key moments" })).toHaveAttribute(
		"data-state",
		"active",
	);
	expect(
		view.container.querySelector('[data-aisa-selected-moment="source-1"]'),
	).toContainElement(screen.getByTestId("recording-player"));
});
