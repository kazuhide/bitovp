import { liveChannelPlanSchema } from "@bitovp/core";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CaptureVmafPanel } from "@/app/live/[id]/capture-vmaf-panel";
import { DvrPanel } from "@/app/live/[id]/dvr-panel";
import { NextActionPanel } from "@/app/live/[id]/next-action-panel";
import { StatusStrip } from "@/app/live/[id]/status-strip";
import {
	buildLiveChannelPlan,
	DEFAULT_LIVE_WIZARD_STATE,
} from "@/app/live/new/build-live-plan";
import { ApiError } from "@/lib/api";
import { renderWithQuery } from "@/test/render";

vi.mock("@/lib/auth/use-role-access", () => import("@/test/owner-role-access"));

/**
 * Battery batch 2d : the channel-detail panels (#103's layers)
 * that had never mounted. The status gates are the substance — a DVR reset
 * that fires on a STOPPED channel or a VMAF capture without a feeder is an
 * API call the product promises not to make.
 */

const apiFetch = vi.fn();
vi.mock("@/lib/api", async (orig) => ({
	...(await orig<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));

const push = vi.fn();
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push, replace: vi.fn() }),
}));

beforeEach(() => {
	vi.clearAllMocks();
});

/** The wizard's own default plan — a real one, not a hand-typed shape.
 * Filled in: exactly what a blank form cannot know (name, output
 * destination, ingest stream key); everything else is the default. */
const PLAN = liveChannelPlanSchema.parse(
	buildLiveChannelPlan({
		...DEFAULT_LIVE_WIZARD_STATE,
		name: "mount-battery",
		redundantRtmp: {
			...DEFAULT_LIVE_WIZARD_STATE.redundantRtmp,
			ingestPoints: [{ applicationName: "liveA", streamKey: "mountkey" }],
		},
		output: {
			...DEFAULT_LIVE_WIZARD_STATE.output,
			credentialId: "11111111-1111-4111-8111-111111111111",
			bucket: "mount-bucket",
		},
		start: { ...DEFAULT_LIVE_WIZARD_STATE.start, streamKey: "mountkey" },
	}),
);

const target = {
	runId: "00000000-0000-4000-8000-0000000000c2",
	encodingId: "enc",
	generation: 7,
};

describe("DvrPanel (ledger #149 batch 2d)", () => {
	it.each([
		"ja",
		"en",
	] as const)("keeps timeshift visible but budget calculation on demand in %s", (locale) => {
		const plan = {
			...PLAN,
			liveManifests: PLAN.liveManifests.map((m) => ({ ...m, timeshift: 120 })),
		};
		renderWithQuery(
			<DvrPanel
				target={target}
				channelId="ch-1"
				status="STOPPED"
				plan={plan}
				stepEntries={[]}
			/>,
			locale,
		);
		expect(screen.queryByTestId("dvr-gauge-bar")).toBeNull();
		expect(screen.getAllByText(/timeshift 120s/).length).toBe(
			plan.liveManifests.length,
		);
		fireEvent.click(
			screen.getAllByRole("button", {
				name: /timeshift 120s/,
			})[0] as HTMLElement,
		);
		expect(screen.getByTestId("dvr-gauge-bar")).toBeVisible();
		fireEvent.keyDown(document, { key: "Escape" });
		expect(screen.queryByTestId("dvr-gauge-bar")).toBeNull();
		expect(apiFetch).not.toHaveBeenCalled();
	});
	it("counts an additional video playlist in the detail-page DVR limit", () => {
		const plan = structuredClone(PLAN);
		const video = plan.muxings.find((muxing) =>
			plan.renditions.some(
				(rendition) =>
					rendition.key === muxing.streamKey && rendition.codec === "H264",
			),
		);
		const audio = plan.muxings.find((muxing) =>
			plan.renditions.some(
				(rendition) =>
					rendition.key === muxing.streamKey && rendition.codec === "AAC",
			),
		);
		const hls = plan.liveManifests.find((manifest) => manifest.kind === "HLS");
		if (!video || video.kind === "MP4" || !audio || hls?.kind !== "HLS")
			throw new Error("DVR fixture missing");
		plan.muxings = [video, audio];
		plan.renditions = plan.renditions.filter((rendition) =>
			[video.streamKey, audio.streamKey].includes(rendition.key),
		);
		plan.liveManifests = [hls];
		hls.timeshift = 18001 * video.segmentLength;
		hls.detailed = {
			additionalMedia: [
				{
					type: "VIDEO",
					name: "Alternate",
					groupId: "alternate",
					muxingKey: video.key,
					uri: "alternate.m3u8",
				},
				{
					type: "VTT",
					name: "Subtitles",
					groupId: "subtitles",
					uri: "subtitles.m3u8",
					vttUrl: "https://example.test/sub.vtt",
				},
				{
					type: "CLOSED_CAPTIONS",
					name: "Captions",
					groupId: "captions",
					muxingKey: video.key,
					instreamId: "CC1",
				},
			],
		};
		renderWithQuery(
			<DvrPanel
				target={target}
				channelId="channel"
				status="STOPPED"
				plan={plan}
				stepEntries={[]}
			/>,
			"en",
		);
		fireEvent.click(screen.getByRole("button", { name: /^HLS.*timeshift/ }));
		expect(screen.getByTestId("dvr-gauge-bar")).toHaveAttribute(
			"data-level",
			"over",
		);
		expect(screen.getByText(/54003 of ~54000/)).toBeInTheDocument();
		expect(apiFetch).not.toHaveBeenCalled();
	});
	it("renders one gauge per live manifest from the real default plan", () => {
		renderWithQuery(
			<DvrPanel
				target={target}
				channelId="ch-1"
				status="RUNNING"
				plan={PLAN}
				stepEntries={[]}
			/>,
		);
		for (const manifest of PLAN.liveManifests) {
			expect(
				screen.getByText(new RegExp(`“${manifest.key}”`)),
			).toBeInTheDocument();
		}
		expect(PLAN.liveManifests.length).toBeGreaterThan(0);
	});

	it("timeshift reset is gated to RUNNING, and says so", () => {
		renderWithQuery(
			<DvrPanel
				target={target}
				channelId="ch-1"
				status="STOPPED"
				plan={PLAN}
				stepEntries={[]}
			/>,
		);
		expect(
			screen.getByRole("button", { name: "Reset timeshift" }),
		).toBeDisabled();
		expect(
			screen.getByText(/Timeshift can only be reset on a RUNNING channel/),
		).toBeInTheDocument();
		expect(
			screen.getByRole("checkbox", { name: /Restart HLS/ }),
		).toBeDisabled();
		expect(apiFetch).not.toHaveBeenCalled();
	});

	it("requires confirmation on the selected scope even if only HLS sequence reset is checked", async () => {
		apiFetch.mockResolvedValue({});
		renderWithQuery(
			<DvrPanel
				target={target}
				channelId="ch-1"
				status="RUNNING"
				plan={PLAN}
				stepEntries={[
					{
						step: "manifest-hls",
						kind: "CREATE_MANIFEST_HLS",
						status: "DONE",
						resourceId: "hls-id",
					} as never,
					{
						step: "manifest-dash",
						kind: "CREATE_MANIFEST_DASH",
						status: "DONE",
						resourceId: "dash-id",
					} as never,
				]}
			/>,
		);
		const button = screen.getByRole("button", { name: "Reset timeshift" });
		fireEvent.click(screen.getByRole("checkbox", { name: /Restart HLS/ }));
		fireEvent.click(button);
		const dialog = screen.getByRole("dialog");
		expect(dialog).toHaveTextContent(/all manifests/);
		expect(dialog).toHaveTextContent(/only the latest segment/);
		expect(dialog).toHaveTextContent(/Restart HLS/);
		fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
		expect(apiFetch).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("checkbox", { name: /manifest-dash/ }));
		expect(screen.queryByRole("checkbox", { name: /Restart HLS/ })).toBeNull();
		fireEvent.click(button);
		const scoped = screen.getByRole("dialog");
		expect(scoped).toHaveTextContent(/selected manifests \(1\)/);
		expect(scoped).toHaveTextContent("dash-id");
		expect(scoped).not.toHaveTextContent("hls-id");
		expect(scoped).not.toHaveTextContent(/Restart HLS/);
		fireEvent.click(
			within(scoped).getByRole("button", { name: "Reset history" }),
		);
		await waitFor(() => expect(apiFetch).toHaveBeenCalledOnce());
		expect(JSON.parse(apiFetch.mock.calls[0]?.[1].body)).toEqual({
			action: "reset-timeshift",
			target,
			manifestIds: ["dash-id"],
		});
	});
	it("does not expand a lost selection to every manifest or send without a run binding", () => {
		const props = { target, channelId: "ch-1", status: "RUNNING", plan: PLAN };
		const view = renderWithQuery(
			<DvrPanel
				{...props}
				stepEntries={[
					{
						step: "manifest-hls",
						kind: "CREATE_MANIFEST_HLS",
						status: "DONE",
						resourceId: "hls-id",
					} as never,
				]}
			/>,
		);
		fireEvent.click(screen.getByRole("checkbox", { name: /manifest-hls/ }));
		fireEvent.change(screen.getByLabelText("Residual period (s)"), {
			target: { value: "0" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Reset timeshift" }));
		expect(screen.getByRole("dialog")).toHaveTextContent("hls-id");
		view.rerender(<DvrPanel {...props} stepEntries={[]} />);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(
			screen.getByRole("button", { name: "Reset timeshift" }),
		).toBeDisabled();
		view.rerender(<DvrPanel {...props} stepEntries={[]} target={null} />);
		expect(
			screen.getByRole("button", { name: "Reset timeshift" }),
		).toBeDisabled();
		expect(apiFetch).not.toHaveBeenCalled();
	});

	function runningDvr(binding: typeof target) {
		return (
			<DvrPanel
				target={binding}
				channelId="ch-1"
				status="RUNNING"
				plan={PLAN}
				stepEntries={[]}
			/>
		);
	}

	it.each([
		{ generation: target.generation + 1 },
		{ runId: "00000000-0000-4000-8000-0000000000c3" },
		{ encodingId: "replacement" },
	])("drops the pending confirmation, HLS choice and cut on a target change %j", (change) => {
		const view = renderWithQuery(runningDvr(target));
		fireEvent.click(screen.getByText("Reset timeshift (RUNNING only)"));
		fireEvent.click(screen.getByRole("checkbox", { name: /Restart HLS/ }));
		fireEvent.change(screen.getByLabelText("Residual period (s)"), {
			target: { value: "0" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Reset timeshift" }));
		expect(screen.getByRole("dialog")).toBeVisible();
		view.rerender(runningDvr({ ...target, ...change }));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(
			screen.getByRole("checkbox", { name: /Restart HLS/ }),
		).not.toBeChecked();
		expect(screen.getByLabelText("Residual period (s)")).toHaveValue("");
		// Returning to the previous target must not revive the confirmation.
		view.rerender(runningDvr(target));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(apiFetch).not.toHaveBeenCalled();
	});

	it.each([
		"success",
		"failure",
	] as const)("keeps the open DVR, pending request and %s across fence updates within one broadcast", async (outcome) => {
		const request = Promise.withResolvers<void>();
		apiFetch.mockReturnValueOnce(request.promise);
		const view = renderWithQuery(runningDvr(target));
		fireEvent.click(screen.getByText("Reset timeshift (RUNNING only)"));
		fireEvent.change(screen.getByLabelText("Residual period (s)"), {
			target: { value: "30" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Reset timeshift" }));
		await waitFor(() => expect(apiFetch).toHaveBeenCalledOnce());
		const next = { ...target, generation: target.generation + 1 };
		view.rerender(runningDvr(next));
		const pending = screen.getByRole("button", { name: "Resetting…" });
		expect(pending).toBeVisible();
		expect(pending).toBeDisabled();
		expect(screen.getByLabelText("Residual period (s)")).toHaveValue("");

		if (outcome === "success") request.resolve();
		else request.reject(new ApiError(409, "Target changed"));
		const feedback =
			outcome === "success" ? /Reset enqueued/ : /Timeshift reset rejected/;
		expect(await screen.findByText(feedback)).toBeVisible();
		const last = { ...next, generation: next.generation + 1 };
		view.rerender(runningDvr(last));
		expect(screen.getByText(feedback)).toBeVisible();
		expect(apiFetch).toHaveBeenCalledOnce();

		view.rerender(runningDvr({ ...last, encodingId: "replacement" }));
		expect(screen.queryByText(feedback)).toBeNull();
		expect(screen.getByLabelText("Residual period (s)")).not.toBeVisible();
	});

	it("shifts a provisioned progressive MP4 archive when resetting the DVR window", async () => {
		apiFetch.mockResolvedValue({});
		const plan = liveChannelPlanSchema.parse({
			...PLAN,
			muxings: [
				...PLAN.muxings,
				{
					kind: "MP4",
					key: "archive",
					streamKey: PLAN.renditions[0]?.key,
					filename: "archive.mp4",
					destination: PLAN.muxings[0]?.destination,
				},
			],
		});
		renderWithQuery(
			<DvrPanel
				target={target}
				channelId="ch-1"
				status="RUNNING"
				plan={plan}
				stepEntries={[
					{
						step: "muxing:archive",
						kind: "CREATE_MUXING_MP4",
						status: "DONE",
						resourceId: "mp4-1",
					} as never,
				]}
			/>,
		);
		fireEvent.click(
			screen.getByRole("checkbox", { name: "Move the MP4 archive start" }),
		);
		fireEvent.click(screen.getByRole("button", { name: "Reset timeshift" }));
		expect(apiFetch).not.toHaveBeenCalled();
		const dialog = screen.getByRole("dialog");
		expect(dialog).toHaveTextContent(/Move the MP4 archive start/);
		fireEvent.click(
			within(dialog).getByRole("button", { name: "Reset history" }),
		);
		await waitFor(() => expect(apiFetch).toHaveBeenCalledOnce());
		const [, init] = apiFetch.mock.calls[0] as [string, { body: string }];
		expect(JSON.parse(init.body)).toEqual({
			action: "reset-timeshift",
			target,
			shiftProgressiveMuxingStartPosition: true,
		});
	});

	it.each([
		"-",
		"1e",
		" ",
		"-0.5",
	])("blocks an incomplete cut (%s) instead of sending a full reset", (value) => {
		renderWithQuery(
			<DvrPanel
				target={target}
				channelId="ch-1"
				status="RUNNING"
				plan={PLAN}
				stepEntries={[]}
			/>,
		);
		fireEvent.change(screen.getByLabelText("Residual period (s)"), {
			target: { value },
		});
		const submit = screen.getByRole("button", { name: "Reset timeshift" });
		expect(submit).toBeDisabled();
		fireEvent.click(submit);
		expect(apiFetch).not.toHaveBeenCalled();
	});
	describe("UTC cuts", () => {
		beforeEach(() => {
			const clock = vi
				.spyOn(Date, "now")
				.mockReturnValue(Date.parse("2026-12-15T12:34:56.999Z"));
			return () => clock.mockRestore();
		});

		it.each([
			["2099-01-01T00:00:00Z", false],
			["2026-12-15T12:34:56Z", true],
		] as const)("confirms a live-edge cut at %s before sending", async (cutoffDateTime, restartHls) => {
			apiFetch.mockResolvedValue({});
			const view = renderWithQuery(runningDvr(target));
			fireEvent.change(screen.getByLabelText("Remove segments through (UTC)"), {
				target: { value: cutoffDateTime },
			});
			if (restartHls)
				fireEvent.click(screen.getByRole("checkbox", { name: /Restart HLS/ }));
			const button = screen.getByRole("button", { name: "Reset timeshift" });
			fireEvent.click(button);
			const dialog = screen.getByRole("dialog");
			expect(dialog).toHaveTextContent(/only the latest segment/);
			expect(dialog).toHaveTextContent(cutoffDateTime);
			if (restartHls) expect(dialog).toHaveTextContent(/Restart HLS/);
			fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
			expect(screen.queryByRole("dialog")).toBeNull();
			expect(view.client.isMutating()).toBe(0);
			expect(apiFetch).not.toHaveBeenCalled();

			fireEvent.click(button);
			fireEvent.click(
				within(screen.getByRole("dialog")).getByRole("button", {
					name: "Reset history",
				}),
			);
			await waitFor(() => expect(apiFetch).toHaveBeenCalledOnce());
			expect(JSON.parse(apiFetch.mock.calls[0]?.[1].body)).toEqual({
				action: "reset-timeshift",
				target,
				cutoffDateTime,
				...(restartHls ? { resetMediaSequence: true } : {}),
			});
		});
		it("submits a past UTC cut with HLS restart without clearing all history", async () => {
			apiFetch.mockResolvedValue({});
			renderWithQuery(runningDvr(target));
			const field = screen.getByLabelText("Remove segments through (UTC)");
			const button = screen.getByRole("button", { name: "Reset timeshift" });
			fireEvent.change(field, { target: { value: "2026-12-15T12:30:00" } });
			expect(button).toBeDisabled();
			fireEvent.change(field, {
				target: { value: "2099-01-01T00:00:00+09:00" },
			});
			expect(button).toBeDisabled();
			expect(screen.getByLabelText("Residual period (s)")).toBeDisabled();
			const cutoffDateTime = "2026-12-15T12:30:00Z";
			fireEvent.change(field, { target: { value: cutoffDateTime } });
			fireEvent.click(screen.getByRole("checkbox", { name: /Restart HLS/ }));
			fireEvent.click(button);
			expect(screen.queryByRole("dialog")).toBeNull();
			await waitFor(() => expect(apiFetch).toHaveBeenCalledOnce());
			const [, init] = apiFetch.mock.calls[0] as [string, { body: string }];
			expect(JSON.parse(init.body)).toEqual({
				action: "reset-timeshift",
				target,
				cutoffDateTime,
				resetMediaSequence: true,
			});
		});
	});
	it("RUNNING: posts reset-timeshift with only the fields the operator set", async () => {
		apiFetch.mockResolvedValue({});
		renderWithQuery(
			<DvrPanel
				target={target}
				channelId="ch-1"
				status="RUNNING"
				plan={PLAN}
				stepEntries={[
					{
						step: "manifest-hls",
						kind: "CREATE_MANIFEST_HLS",
						status: "DONE",
						resourceId: "man-1",
					} as never,
				]}
			/>,
		);
		fireEvent.change(screen.getByLabelText("Residual period (s)"), {
			target: { value: "600" },
		});
		fireEvent.click(screen.getByRole("checkbox", { name: /manifest-hls/ }));
		fireEvent.click(screen.getByRole("button", { name: "Reset timeshift" }));
		await waitFor(() => expect(apiFetch).toHaveBeenCalledOnce());
		const [url, init] = apiFetch.mock.calls[0] as [string, { body: string }];
		expect(url).toBe("/api/live-channels/ch-1/actions");
		// offset stayed empty — it must be ABSENT, not 0: an explicit 0 offset
		// and "no offset" are different requests to Bitmovin.
		expect(JSON.parse(init.body)).toEqual({
			action: "reset-timeshift",
			target,
			residualPeriodInSeconds: 600,
			manifestIds: ["man-1"],
		});
	});
});

describe("NextActionPanel (ledger #149 batch 2d)", () => {
	it("names the action and stamps its code for the e2e hooks", () => {
		renderWithQuery(
			<NextActionPanel
				action={{ code: "START_ENCODER", tone: "act", section: "sec-actions" }}
			/>,
		);
		expect(screen.getByText("Start the channel")).toBeInTheDocument();
		expect(
			document.querySelector('[data-next-action="START_ENCODER"]'),
		).not.toBeNull();
	});
});

describe("StatusStrip (ledger #149 batch 2d)", () => {
	/**
	 *  added two TIME cells (next event, runtime). Every arm below is
	 * about a DIFFERENT cell, so they share one quiet default: nothing armed,
	 * no run up, no cap. `channel-hierarchy.test.tsx` owns the arms where the
	 * time cells themselves carry the assertion.
	 */
	const TIME_CELLS = {
		nextEvent: null,
		runStartedAt: null,
		runEndedAt: null,
		maxRunMinutes: null,
		programmeHref: "#layer-programme",
	} as const;

	it("omits the count for an unread alert list", () => {
		renderWithQuery(
			<StatusStrip
				openAlerts="unknown"
				playableCount={2}
				{...TIME_CELLS}
				active
				nowMs={Date.parse("2026-08-21T12:00:00.000Z")}
			/>,
		);
		const cell = document.querySelector('[data-status-cell="alerts"]');
		expect(cell).toBeNull();
	});

	it("a measured zero still reads zero, in the healthy colour", () => {
		// The counterfactual for the arm above: "unknown" must not swallow the
		// real answer.
		renderWithQuery(
			<StatusStrip
				openAlerts={0}
				playableCount={2}
				{...TIME_CELLS}
				active
				nowMs={Date.parse("2026-08-21T12:00:00.000Z")}
			/>,
		);
		const cell = document.querySelector('[data-status-cell="alerts"]');
		expect(cell?.textContent).toBe("0");
		expect(cell?.className).toContain("text-emerald-400");
	});
});

describe("CaptureVmafPanel (ledger #149 batch 2d)", () => {
	it("outside RUNNING it only explains itself — no query-driven UI", () => {
		renderWithQuery(
			<CaptureVmafPanel channelId="ch-1" channelStatus="STOPPED" />,
		);
		expect(
			screen.getByText(
				"VMAF capture is available while the channel is RUNNING.",
			),
		).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Capture VMAF" })).toBeNull();
	});

	it("RUNNING without a feeder session: capture stays disabled with the warning", async () => {
		apiFetch.mockResolvedValue({ items: [] });
		renderWithQuery(
			<CaptureVmafPanel channelId="ch-1" channelStatus="RUNNING" />,
		);
		expect(
			await screen.findByRole("button", { name: "Capture VMAF" }),
		).toBeDisabled();
		expect(await screen.findByRole("alert")).toBeInTheDocument();
	});

	it("RUNNING with a pushing feeder: capture posts the window and routes to QC", async () => {
		apiFetch.mockImplementation(async (url: string) => {
			if (url.startsWith("/api/feeder-sessions")) {
				return { items: [{ id: "fs-1", status: "PUSHING" }] };
			}
			if (url.endsWith("/capture-vmaf")) {
				return { id: "qc-123" };
			}
			throw new Error(`unexpected fetch ${url}`);
		});
		renderWithQuery(
			<CaptureVmafPanel channelId="ch-1" channelStatus="RUNNING" />,
		);
		const button = await screen.findByRole("button", { name: "Capture VMAF" });
		await waitFor(() => expect(button).toBeEnabled());
		fireEvent.click(button);
		await waitFor(() => expect(push).toHaveBeenCalledWith("/qc/qc-123"));
		const capturePost = apiFetch.mock.calls.find(([u]) =>
			String(u).endsWith("/capture-vmaf"),
		) as [string, { body: string }];
		expect(JSON.parse(capturePost[1].body)).toEqual({ windowSeconds: 120 });
	});

	it("a coded first-publish 409 renders natural Japanese and withholds raw route prose", async () => {
		apiFetch.mockImplementation(async (url: string) => {
			if (url.startsWith("/api/feeder-sessions")) {
				return { items: [{ id: "fs-1", status: "PUSHING" }] };
			}
			if (url.endsWith("/capture-vmaf")) {
				throw new ApiError(409, "VMAF capture raw English diagnostic", {
					code: "LIVE_VMAF_FIRST_SEGMENT_PENDING",
				});
			}
			throw new Error(`unexpected fetch ${url}`);
		});
		renderWithQuery(
			<CaptureVmafPanel channelId="ch-1" channelStatus="RUNNING" />,
			"ja",
		);
		const button = await screen.findByRole("button", {
			name: "VMAF をキャプチャ",
		});
		await waitFor(() => expect(button).toBeEnabled());
		fireEvent.click(button);
		const alert = await screen.findByRole("alert");
		expect(alert).toHaveTextContent(
			"対象すべての出力セグメントをまだ確認できません。入力・出力を確認し、少し待って再実行してください。",
		);
		expect(alert).not.toHaveTextContent(/raw English|VMAF capture raw/);
		// And the operator stays put: a push here would carry them to a /qc
		// report for a job that was never created.
		expect(push).not.toHaveBeenCalled();
	});
});
