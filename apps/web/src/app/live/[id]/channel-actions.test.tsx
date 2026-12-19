import type { LiveChannelPlan, StepLogEntry } from "@bitovp/core";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithQuery as wrap } from "@/test/render";

const apiFetch = vi.fn();
vi.mock("@/lib/api", async (orig) => ({
	...(await orig<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));

const routerPush = vi.fn();
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: routerPush }),
}));

import {
	ChannelCueForm,
	ChannelDangerZone,
	ChannelLifecycleActions,
	ChannelRtmpIngestPoints,
	DuplicateChannelButton,
} from "./channel-actions";

const CHANNEL_ID = "00000000-0000-4000-8000-0000000000c1";
const RUN_ID = "00000000-0000-4000-8000-0000000000c2";
const rtmpPoints = [
	{ applicationName: "primary", streamKey: "private-primary" },
	{ applicationName: "backup", streamKey: "private-backup" },
];
const rtmpPlan = {
	liveInput: { kind: "REDUNDANT_RTMP", ingestPoints: rtmpPoints },
} as LiveChannelPlan;

beforeEach(() => {
	vi.clearAllMocks();
	apiFetch.mockImplementation(async (input: string) =>
		input === "/api/auth/session"
			? {
					mode: "password",
					configured: true,
					authenticated: true,
					loginKind: "password-form",
				}
			: { deleted: true },
	);
});

/**
 *  split the old single `ChannelActions` into four components, so
 * these pins now name the component that OWNS each control. The properties
 * being protected are unchanged — delete is refused while the channel is up,
 * and restart is offered only where it can succeed .
 */
describe("ChannelDangerZone — delete", () => {
	it("disables delete while the channel is RUNNING", () => {
		wrap(<ChannelDangerZone channelId={CHANNEL_ID} status="RUNNING" />);
		expect(
			screen.getByRole("button", { name: /Delete channel \(disabled\)/ }),
		).toBeDisabled();
	});

	it("confirms then DELETEs a STOPPED channel and redirects to /live", async () => {
		wrap(<ChannelDangerZone channelId={CHANNEL_ID} status="STOPPED" />);

		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "Delete channel" }));
		await user.click(screen.getByRole("button", { name: "Delete" }));

		await waitFor(() => {
			const call = apiFetch.mock.calls.find(
				(c) =>
					String(c[0]) === `/api/live-channels/${CHANNEL_ID}` &&
					(c[1] as RequestInit)?.method === "DELETE",
			);
			expect(call).toBeTruthy();
		});
		await waitFor(() => expect(routerPush).toHaveBeenCalledWith("/live"));
	});
});

describe("ChannelLifecycleActions — restart is only offered where it can work (ledger #107)", () => {
	it.each([
		["SFTP", [{ kind: "SFTP" }], [], /SFTP output/],
		[
			"AC3",
			[],
			[{ codec: "AC3" }],
			/AC3 and EAC3.*Copy settings and edit.*Edit JSON/,
		],
		[
			"EAC3",
			[],
			[{ codec: "EAC3" }],
			/AC3 and EAC3.*Copy settings and edit.*Edit JSON/,
		],
		[
			"old preset",
			[],
			[
				{
					codec: "H264",
					key: "video",
					height: 720,
					bitrate: 1500000,
					presetConfiguration: "LIVE_LOWER_LATENCY",
				},
			],
			/video configuration/,
		],
		[
			"over 135 slices",
			[],
			[
				{
					codec: "H264",
					key: "video",
					height: 720,
					bitrate: 1500000,
					slices: 136,
				},
			],
			/video configuration/,
		],
	])("keeps copy and stop available but prevents starting an incompatible %s channel", async (_name, outputs, renditions, reason) => {
		const panel = (status: "STOPPED" | "RUNNING") => (
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				plan={{ ...rtmpPlan, outputs, renditions } as LiveChannelPlan}
				status={status}
				hasEncoding
			>
				<button type="button">Copy setup</button>
			</ChannelLifecycleActions>
		);
		const view = wrap(panel("STOPPED"));
		expect(screen.getByText(reason)).toBeVisible();
		expect(screen.getByRole("button", { name: "Copy setup" })).toBeEnabled();
		expect(
			screen.queryByRole("button", { name: "Start a new run" }),
		).toBeNull();
		view.rerender(panel("RUNNING"));
		expect(screen.getByRole("button", { name: "Stop channel" })).toBeEnabled();
		expect(screen.queryByRole("button", { name: /Restart/ })).toBeNull();
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(false);
	});
	it("sends the airing, encoding and generation displayed by the ordinary Stop confirmation", async () => {
		wrap(
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				runId={RUN_ID}
				encodingId="view-encoder"
				generation={9}
				status="RUNNING"
				hasEncoding
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: "Stop channel" }));
		await userEvent.click(
			within(screen.getByRole("dialog")).getByRole("button", {
				name: "Stop channel",
			}),
		);
		await waitFor(() =>
			expect(apiFetch).toHaveBeenCalledWith(
				`/api/live-channels/${CHANNEL_ID}/actions`,
				{
					method: "POST",
					body: JSON.stringify({
						action: "stop",
						target: {
							runId: RUN_ID,
							encodingId: "view-encoder",
							generation: 9,
						},
					}),
				},
			),
		);
	});
	it("confirms the displayed archived encoder even before its primary pointer is restored", async () => {
		wrap(
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				runId={RUN_ID}
				status="ERROR"
				hasEncoding={false}
				hasError
				archivedStopRevision={"a".repeat(64)}
			/>,
		);
		expect(screen.getByRole("button", { name: "Stop channel" })).toBeEnabled();
		expect(screen.queryByRole("button", { name: /restart/i })).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Stop channel" }));
		await userEvent.click(
			within(screen.getByRole("dialog")).getByRole("button", {
				name: "Stop channel",
			}),
		);
		await waitFor(() =>
			expect(apiFetch).toHaveBeenCalledWith(
				`/api/live-channels/${CHANNEL_ID}/actions`,
				{
					method: "POST",
					body: JSON.stringify({
						action: "recover-archived-stop",
						runId: RUN_ID,
						revision: "a".repeat(64),
					}),
				},
			),
		);
	});
	it("closes an open Stop confirmation if the selected archive changes", async () => {
		const props = {
			channelId: CHANNEL_ID,
			runId: RUN_ID,
			status: "STOPPED" as const,
			hasEncoding: false,
		};
		const view = wrap(
			<ChannelLifecycleActions
				{...props}
				archivedStopRevision={"1".repeat(64)}
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: "Stop channel" }));
		expect(screen.getByRole("dialog")).toBeInTheDocument();
		view.rerender(
			<ChannelLifecycleActions
				{...props}
				archivedStopRevision={"2".repeat(64)}
			/>,
		);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(false);
	});
	it("groups the re-air and copy buttons without successful preview or pricing banners", async () => {
		apiFetch.mockImplementation(async (input: string) =>
			input.startsWith("/api/live-channels/moq-readiness?")
				? { status: "ready", issues: [] }
				: { ok: true },
		);
		wrap(
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				runId={RUN_ID}
				status="STOPPED"
				hasEncoding={false}
				plan={
					{
						...rtmpPlan,
						start: { encodingOption: "CUSTOM" },
						outputs: [{ kind: "MOQ" }],
					} as LiveChannelPlan
				}
			>
				<button type="button">Copy setup</button>
			</ChannelLifecycleActions>,
		);
		const start = screen.getByRole("button", { name: "Start a new run" });
		await waitFor(() => expect(start).toBeEnabled());
		expect(start.parentElement).toContainElement(
			screen.getByRole("button", { name: "Copy setup" }),
		);
		expect(screen.queryByText(/MoQ preview (ready|configured)/i)).toBeNull();
		expect(
			screen.queryByText("This configuration will use Custom Live."),
		).toBeNull();
	});

	it("shows the server-side MoQ check for a re-air before offering the usual start", async () => {
		apiFetch.mockImplementation(async (input: string) => {
			if (input === `/api/live-channels/moq-readiness?channelId=${CHANNEL_ID}`)
				return {
					status: "needs-configuration",
					issues: ["player-bundle-unavailable"],
				};
			return { ok: true };
		});
		wrap(
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				runId={RUN_ID}
				status="STOPPED"
				hasEncoding={false}
				plan={
					{
						...rtmpPlan,
						start: { encodingOption: "CUSTOM" },
						outputs: [{ kind: "MOQ" }],
					} as LiveChannelPlan
				}
			/>,
		);
		const start = screen.getByRole("button", { name: "Start a new run" });
		expect(start).toBeDisabled();
		expect(
			await screen.findByText("MoQ preview needs configuration"),
		).toBeInTheDocument();
		expect(
			screen.getByText("Verify the Player Web X bundle."),
		).toBeInTheDocument();
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(false);
		expect(start).toBeEnabled();
		await userEvent.click(start);
		await waitFor(() =>
			expect(apiFetch).toHaveBeenCalledWith(
				`/api/live-channels/${CHANNEL_ID}/actions`,
				expect.objectContaining({ method: "POST", body: '{"action":"start"}' }),
			),
		);
	});

	it("offers a fresh run after provider-confirmed termination of an error run", () => {
		wrap(
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				runId={RUN_ID}
				status="ERROR"
				hasEncoding
				providerTerminal
			/>,
		);
		expect(
			screen.getByRole("button", { name: "Start a new run" }),
		).toBeEnabled();
		expect(
			screen.queryByRole("button", { name: /stop channel|restart/i }),
		).toBeNull();
	});

	it("binds the retry of an interrupted active AISA stop to the displayed airing", async () => {
		wrap(
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				runId={RUN_ID}
				encodingId="encoder-1"
				status="STOPPING"
				hasEncoding
				managedAisa
				canResumeAisaStop
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: "Stop channel" }));
		await userEvent.click(
			within(screen.getByRole("dialog")).getByRole("button", {
				name: "Stop channel",
			}),
		);
		await waitFor(() =>
			expect(apiFetch).toHaveBeenCalledWith(
				`/api/live-channels/${CHANNEL_ID}/actions`,
				{
					method: "POST",
					body: JSON.stringify({
						action: "retry-aisa-stop",
						runId: RUN_ID,
						encodingId: "encoder-1",
					}),
				},
			),
		);
	});
	it("targets finalization recovery at the ended AISA encoder while local state is running", async () => {
		wrap(
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				runId={RUN_ID}
				encodingId="encoder-1"
				status="RUNNING"
				hasEncoding
				providerTerminal
				managedAisa
				canRetryAisaFinalization
			/>,
		);
		expect(
			screen.queryByRole("button", { name: "Start a new run" }),
		).toBeNull();
		await userEvent.click(
			screen.getByRole("button", { name: "Retry finalization" }),
		);
		await userEvent.click(
			within(screen.getByRole("dialog")).getByRole("button", {
				name: "Retry finalization",
			}),
		);
		await waitFor(() =>
			expect(apiFetch).toHaveBeenCalledWith(
				`/api/live-channels/${CHANNEL_ID}/actions`,
				{
					method: "POST",
					body: JSON.stringify({
						action: "retry-finalization",
						runId: RUN_ID,
						encodingId: "encoder-1",
					}),
				},
			),
		);
	});

	it("closes a pending Stop confirmation when that encoding is found ended", async () => {
		const pending = {
			channelId: CHANNEL_ID,
			runId: RUN_ID,
			hasEncoding: true,
			status: "ERROR" as const,
		};
		const view = wrap(<ChannelLifecycleActions {...pending} />);
		await userEvent.click(screen.getByRole("button", { name: "Stop channel" }));
		expect(screen.getByRole("dialog")).toBeInTheDocument();
		view.rerender(<ChannelLifecycleActions {...pending} providerTerminal />);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(false);
	});

	it("discards finalization confirmation after the encoder changes on the same run", async () => {
		const ended = {
			channelId: CHANNEL_ID,
			runId: RUN_ID,
			status: "STOPPING" as const,
			hasEncoding: true,
			providerTerminal: true,
			managedAisa: true,
			canRetryAisaFinalization: true,
		};
		const view = wrap(
			<ChannelLifecycleActions {...ended} encodingId="encoder-1" />,
		);
		await userEvent.click(
			screen.getByRole("button", { name: "Retry finalization" }),
		);
		expect(screen.getByRole("dialog")).toBeInTheDocument();
		view.rerender(
			<ChannelLifecycleActions {...ended} encodingId="encoder-2" />,
		);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(false);
	});

	it("keeps Stop available when an assigned encoder's error has no terminal confirmation", () => {
		wrap(
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				status="ERROR"
				hasEncoding
				hasError
			/>,
		);
		expect(screen.getByRole("button", { name: "Stop channel" })).toBeEnabled();
	});

	it("does not offer a channel-wide stop from an ended encoder with a retained cleanup error", () => {
		wrap(
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				status="STOPPED"
				hasEncoding
				hasError
				providerTerminal
			/>,
		);
		expect(
			screen.queryByRole("button", { name: "Start a new run" }),
		).toBeNull();
		expect(screen.queryByRole("button", { name: "Stop channel" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Retry cleanup" })).toBeNull();
	});

	it("keeps declared RTMP endpoints readable when changes are unavailable", () => {
		wrap(
			<ChannelRtmpIngestPoints
				channelId={CHANNEL_ID}
				points={rtmpPoints}
				encoderIp="203.0.113.8"
			/>,
		);
		expect(screen.getByText("RTMP ingest points")).toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: "Apply selected points" }),
		).toBeNull();
		expect(screen.getAllByLabelText("Server URL")[0]).toHaveValue(
			"rtmp://203.0.113.8/primary",
		);
		expect(
			screen.getByRole("button", {
				name: "Copy Full RTMP target for primary (point 1)",
			}),
		).toBeEnabled();
		expect(
			screen.getByRole("button", {
				name: "Copy Stream key for backup (point 2)",
			}),
		).toBeEnabled();
	});

	it("updates declared points with references and displayed run only", async () => {
		wrap(
			<ChannelRtmpIngestPoints
				channelId={CHANNEL_ID}
				runId={RUN_ID}
				points={rtmpPoints}
				encoderIp="203.0.113.8"
			/>,
		);
		await userEvent.click(
			await screen.findByRole("checkbox", { name: /Include primary/ }),
		);
		await userEvent.click(
			screen.getByRole("button", { name: "Apply selected points" }),
		);
		await screen.findByText("Update queued");
		const call = apiFetch.mock.calls.find(
			([, options]) => options?.method === "POST",
		);
		expect(JSON.parse(call?.[1].body)).toMatchObject({
			action: "update-rtmp-ingest",
			runId: RUN_ID,
			pointIndexes: [1],
			requestId: expect.any(String),
		});
		expect(JSON.stringify(call)).not.toContain("private-");
	});
	it("hides RTMP mutation from viewers", async () => {
		apiFetch.mockResolvedValue({
			mode: "users",
			configured: true,
			authenticated: true,
			loginKind: "password-form",
			role: "VIEWER",
		});
		wrap(
			<ChannelRtmpIngestPoints
				channelId={CHANNEL_ID}
				runId={RUN_ID}
				points={rtmpPoints}
				encoderIp="203.0.113.8"
			/>,
		);
		await waitFor(() =>
			expect(apiFetch).toHaveBeenCalledWith("/api/auth/session", {
				cache: "no-store",
			}),
		);
		expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: "Apply selected points" }),
		).not.toBeInTheDocument();
	});
	it("drops selected points when the current run changes and keeps provider errors explicit", async () => {
		apiFetch.mockImplementation(async (url: string) => {
			if (url === "/api/auth/session")
				return {
					mode: "password",
					configured: true,
					authenticated: true,
					loginKind: "password-form",
				};
			throw new Error("unavailable");
		});
		const view = wrap(
			<ChannelRtmpIngestPoints
				key={RUN_ID}
				channelId={CHANNEL_ID}
				runId={RUN_ID}
				points={rtmpPoints}
				encoderIp="203.0.113.8"
			/>,
		);
		await userEvent.click(
			await screen.findByRole("checkbox", { name: /Include primary/ }),
		);
		await userEvent.click(
			screen.getByRole("button", { name: "Apply selected points" }),
		);
		await screen.findByRole("alert");
		view.rerender(
			<ChannelRtmpIngestPoints
				key="next-run"
				channelId={CHANNEL_ID}
				runId="00000000-0000-4000-8000-0000000000c3"
				points={rtmpPoints}
				encoderIp="203.0.113.9"
			/>,
		);
		expect(
			await screen.findByRole("checkbox", { name: /Include primary/ }),
		).toBeChecked();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});
	const render = (status: "RUNNING" | "STOPPED" | "ERROR" | "CREATED") =>
		wrap(
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				status={status}
				hasEncoding
			/>,
		);

	it("does NOT offer restart on a STOPPED channel — its encoding is FINISHED", () => {
		// The defect an operator hit on 2026-08-16: the button was there, and
		// Bitmovin answered 409 code 2028 ("not possible in its current state
		// 'FINISHED'"). stopChannel calls stopLiveEncoding, so STOPPED implies
		// a terminal encoding whose infrastructure is deallocated — restart
		// cannot succeed, ever, and offering it is a false affordance.
		const view = render("STOPPED");
		expect(
			screen.queryByRole("button", {
				name: /チャンネルを再起動|Restart channel/i,
			}),
		).toBeNull();
		view.unmount();
	});

	it("DOES offer restart while RUNNING or in ERROR — where the encoder may still be up", () => {
		for (const status of ["RUNNING", "ERROR"] as const) {
			const view = render(status);
			expect(
				screen.getByRole("button", {
					name: /チャンネルを再起動|Restart channel/i,
				}),
				status,
			).toBeInTheDocument();
			view.unmount();
		}
	});

	/* Lifecycle buttons describe channel operations; provider encoder details remain secondary. */
	it("labels start and stop as CHANNEL operations in both locales", () => {
		for (const [locale, start, stop] of [
			["en", "Start channel", "Stop channel"],
			["ja", "チャンネルを開始", "チャンネルを停止"],
		] as const) {
			const created = wrap(
				<ChannelLifecycleActions
					channelId={CHANNEL_ID}
					status="CREATED"
					hasEncoding={false}
				/>,
				locale,
			);
			expect(screen.getByRole("button", { name: start })).toBeInTheDocument();
			expect(
				screen.queryByRole("button", { name: /エンコーダー|encoder/i }),
				locale,
			).toBeNull();
			created.unmount();
			const running = wrap(
				<ChannelLifecycleActions
					channelId={CHANNEL_ID}
					status="RUNNING"
					hasEncoding
				/>,
				locale,
			);
			expect(screen.getByRole("button", { name: stop })).toBeInTheDocument();
			expect(
				screen.queryByRole("button", { name: /エンコーダー|encoder/i }),
				locale,
			).toBeNull();
			running.unmount();
		}
	});

	/**
	 * The lifecycle row carries neither Duplicate nor Delete. It is the
	 * header control, and a Delete beside Stop in a fixed
	 * header creates an avoidable mis-click risk.
	 * Duplicate is the recovery for a stopped channel and still exists — one
	 * layer down, in Advanced.
	 */
	it("carries neither copy-settings nor delete inside the lifecycle control", () => {
		render("STOPPED");
		expect(
			screen.queryByRole("button", {
				name: /設定をコピーして編集|Copy settings and edit/i,
			}),
		).toBeNull();
		expect(
			screen.queryByRole("button", { name: /Delete channel/i }),
		).toBeNull();
	});
});

describe("DuplicateChannelButton", () => {
	it("still offers the real recovery for a stopped channel, and routes to the wizard", async () => {
		wrap(<DuplicateChannelButton channelId={CHANNEL_ID} />);
		await userEvent.click(
			await screen.findByRole("button", {
				name: /設定をコピーして編集|Copy settings and edit/i,
			}),
		);
		expect(routerPush).toHaveBeenCalledWith(`/live/new?from=${CHANNEL_ID}`);
	});
});

describe("ChannelCueForm — target selection", () => {
	const hls: StepLogEntry = {
		kind: "CREATE_MANIFEST_HLS",
		step: "manifest:hls",
		status: "DONE",
		resourceId: "hls-1",
		payload: {},
		refs: {},
	};
	const dash: StepLogEntry = {
		...hls,
		kind: "CREATE_MANIFEST_DASH",
		step: "manifest:dash",
		resourceId: "dash-2",
	};
	const form = (stepEntries: StepLogEntry[]) => (
		<ChannelCueForm
			channelId={CHANNEL_ID}
			status="RUNNING"
			stepEntries={stepEntries}
		/>
	);
	const sent = () =>
		apiFetch.mock.calls
			.filter(([url]) => url === `/api/live-channels/${CHANNEL_ID}/actions`)
			.map(([, init]) => {
				expect(init.method).toBe("POST");
				return JSON.parse(init.body);
			});

	it.each([
		"CREATED",
		"PROVISIONING",
		"STOPPING",
		"STOPPED",
		"ERROR",
	] as const)("does not expose sending during %s", (status) => {
		wrap(
			<ChannelCueForm
				channelId={CHANNEL_ID}
				status={status}
				stepEntries={[hls]}
			/>,
		);
		expect(
			screen.getByText(/only be inserted into a RUNNING/),
		).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Insert cue" })).toBeNull();
		expect(sent()).toEqual([]);
	});

	it("requires explicit confirmation to return to all manifests when the only selected target disappears", async () => {
		const user = userEvent.setup();
		const view = wrap(form([hls]));
		await user.click(screen.getByRole("checkbox", { name: /hls-1/ }));
		view.rerender(form([]));
		const send = screen.getByRole("button", { name: "Insert cue" });
		expect(send).toBeDisabled();
		expect(screen.getByRole("alert")).toHaveTextContent(/all manifests/);
		const reset = screen.getByRole("button", {
			name: "Clear unavailable selections",
		});
		reset.focus();
		await user.keyboard("{Enter}");
		expect(sent()).toEqual([]);
		expect(send).toBeEnabled();
		await user.click(send);
		await screen.findByText("SCTE-35 cue enqueued.");
		expect(sent()).toEqual([
			{ action: "scte35", cueDuration: 30, requestId: expect.any(String) },
		]);
	});

	it("blocks a missing target until explicit reset, without silently widening the cue", async () => {
		const user = userEvent.setup();
		const view = wrap(form([hls, dash]));
		await user.click(screen.getByRole("checkbox", { name: /hls-1/ }));
		await user.click(screen.getByRole("checkbox", { name: /dash-2/ }));
		view.rerender(form([dash]));
		const send = screen.getByRole("button", { name: "Insert cue" });
		expect(send).toBeDisabled();
		expect(screen.getByRole("alert")).toHaveTextContent(/manifest/i);
		await user.click(send);
		expect(sent()).toEqual([]);
		await user.click(
			screen.getByRole("button", { name: "Clear unavailable selections" }),
		);
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.getByRole("checkbox", { name: /dash-2/ })).toBeChecked();
		await user.click(send);
		await screen.findByText("SCTE-35 cue enqueued.");
		expect(sent()).toEqual([
			{
				action: "scte35",
				cueDuration: 30,
				manifestIds: ["dash-2"],
				requestId: expect.any(String),
			},
		]);
	});

	it("keeps one request ID when a retry reorders the same targets after a lost response", async () => {
		const user = userEvent.setup();
		apiFetch.mockRejectedValueOnce(new Error("response lost"));
		wrap(form([hls, dash]));
		const hlsBox = screen.getByRole("checkbox", { name: /hls-1/ });
		const dashBox = screen.getByRole("checkbox", { name: /dash-2/ });
		const button = screen.getByRole("button", { name: "Insert cue" });
		await user.click(hlsBox);
		await user.click(dashBox);
		await user.click(button);
		await screen.findByRole("alert");
		await user.click(hlsBox);
		await user.click(hlsBox);
		await user.click(button);
		await screen.findByText("SCTE-35 cue enqueued.");
		const calls = sent();
		expect(calls).toHaveLength(2);
		expect(calls[1].requestId).toBe(calls[0].requestId);
		expect(calls[1].manifestIds).toEqual(["dash-2", "hls-1"]);
	});

	it("sends only selected completed HLS/DASH IDs and omits manifestIds after deselection", async () => {
		const user = userEvent.setup();
		wrap(
			form([
				hls,
				dash,
				{
					...hls,
					step: "manifest:pending",
					status: "PENDING",
					resourceId: "pending",
				},
				{
					...dash,
					step: "manifest:failed",
					status: "FAILED",
					resourceId: "failed",
				},
				{ ...hls, step: "manifest:empty", resourceId: undefined },
				{
					...hls,
					step: "muxing:v720",
					kind: "CREATE_MUXING_FMP4",
					resourceId: "muxing-id",
				},
			]),
		);
		expect(screen.getAllByRole("checkbox")).toHaveLength(2);
		const duration = screen.getByRole("spinbutton", { name: /Cue duration/ });
		const button = screen.getByRole("button", { name: "Insert cue" });
		for (const value of ["", "0", "-2"]) {
			fireEvent.change(duration, { target: { value } });
			expect(button).toBeDisabled();
		}
		fireEvent.change(duration, { target: { value: "15.5" } });
		const select = screen.getByRole("checkbox", { name: /hls-1/ });
		await user.click(select);
		await user.click(button);
		await screen.findByText("SCTE-35 cue enqueued.");
		expect(screen.queryByText(/Last cue inserted at/)).toBeNull();
		await user.click(select);
		await user.click(button);
		await waitFor(() => expect(sent()).toHaveLength(2));
		const expected = {
			action: "scte35",
			requestId: expect.stringMatching(
				/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i,
			),
			cueDuration: 15.5,
		};
		expect(sent()).toEqual([{ ...expected, manifestIds: ["hls-1"] }, expected]);
	});
});

describe("ChannelCueForm request identity", () => {
	it("reuses the request ID after failure and rotates it only after success", async () => {
		let cueCalls = 0;
		apiFetch.mockImplementation(async (input: string) => {
			if (input === "/api/auth/session") {
				return {
					mode: "password",
					configured: true,
					authenticated: true,
					loginKind: "password-form",
				};
			}
			cueCalls += 1;
			if (cueCalls === 1) throw new Error("response lost");
			return { acknowledged: true };
		});
		wrap(
			<ChannelCueForm
				channelId={CHANNEL_ID}
				status="RUNNING"
				stepEntries={[]}
			/>,
		);
		const button = await screen.findByRole("button", {
			name: /Insert cue|キューを挿入/i,
		});
		const user = userEvent.setup();

		await user.click(button);
		await waitFor(() => expect(cueCalls).toBe(1));
		await user.click(button);
		await waitFor(() => expect(cueCalls).toBe(2));
		await user.click(button);
		await waitFor(() => expect(cueCalls).toBe(3));

		const bodies = apiFetch.mock.calls
			.filter(([url]) => String(url).endsWith("/actions"))
			.map(([, init]) => JSON.parse(String((init as RequestInit).body)));
		expect(bodies[0].requestId).toBe(bodies[1].requestId);
		expect(bodies[2].requestId).not.toBe(bodies[1].requestId);
	});
});

describe("startup cancellation controls", () => {
	it("keeps Cancel after a start acknowledgement while the channel projection is stale", async () => {
		apiFetch.mockResolvedValue({ status: "PROVISIONING" });
		const view = wrap(
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				status="CREATED"
				hasEncoding={false}
				generation={4}
			/>,
		);
		await userEvent.click(
			screen.getByRole("button", { name: "Start channel" }),
		);
		await screen.findByText("Channel start accepted.");
		expect(screen.getByRole("button", { name: "Cancel start" })).toBeEnabled();
		expect(screen.queryByRole("button", { name: "Start channel" })).toBeNull();

		view.rerender(
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				status="PROVISIONING"
				hasEncoding={false}
				generation={5}
				runId={RUN_ID}
				runStatus="PROVISIONING"
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: "Cancel start" }));
		await screen.findByText("Start cancellation requested.");
		const actionsUrl = ["/api/live-channels", CHANNEL_ID, "actions"].join("/");
		expect(apiFetch).toHaveBeenCalledWith(actionsUrl, {
			method: "POST",
			body: JSON.stringify({
				action: "cancel-start",
				generation: 5,
				runId: RUN_ID,
			}),
		});
	});

	it("keeps Cancel enabled while Start response is pending, then binds its generation", async () => {
		let finishStart!: (value: unknown) => void;
		const pending = new Promise((resolve) => {
			finishStart = resolve;
		});
		apiFetch.mockImplementation(async (url: string, options?: RequestInit) => {
			if (url === "/api/auth/session")
				return {
					mode: "password",
					configured: true,
					authenticated: true,
					loginKind: "password-form",
				};
			if (!options) return { liveEffectFenceVersion: 5 };
			const body = JSON.parse(String(options.body));
			if (body.action === "start") return pending;
			return { status: "STOPPING", cancellationRequested: true };
		});
		wrap(
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				status="STOPPED"
				hasEncoding
				generation={4}
				runId={RUN_ID}
			/>,
		);
		await userEvent.click(
			screen.getByRole("button", { name: "Start a new run" }),
		);
		const cancel = await screen.findByRole("button", { name: "Cancel start" });
		expect(cancel).toBeEnabled();
		await userEvent.click(cancel);
		await waitFor(() =>
			expect(
				apiFetch.mock.calls.some(
					(c) =>
						c[1] &&
						JSON.parse(String((c[1] as RequestInit).body)).action ===
							"cancel-start",
				),
			).toBe(true),
		);
		const call = apiFetch.mock.calls.find(
			(c) =>
				c[1] &&
				JSON.parse(String((c[1] as RequestInit).body)).action ===
					"cancel-start",
		);
		if (!call) throw new Error("Expected cancel request");
		expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({
			action: "cancel-start",
			generation: 5,
		});
		finishStart({ status: "PROVISIONING" });
		await screen.findByText("Start cancellation requested.");
	});
	it("shows cancellation in progress from durable server state without claiming stopped", () => {
		wrap(
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				status="PROVISIONING"
				hasEncoding={false}
				cancelRequested
				generation={5}
				runId={RUN_ID}
			/>,
		);
		expect(
			screen.getByRole("button", { name: "Cancelling start" }),
		).toBeDisabled();
		expect(
			screen.queryByRole("button", { name: "Start channel" }),
		).not.toBeInTheDocument();
	});

	it("keeps a new start blocked until the run with a durable cancellation stops", () => {
		const props = {
			channelId: CHANNEL_ID,
			status: "STOPPED",
			hasEncoding: false,
			cancelRequested: true,
			generation: 5,
			runId: RUN_ID,
		} as const;
		const view = wrap(<ChannelLifecycleActions {...props} runStatus="ERROR" />);
		expect(
			screen.getByRole("button", { name: "Cancelling start" }),
		).toBeDisabled();
		expect(
			screen.queryByRole("button", { name: "Start a new run" }),
		).toBeNull();

		view.rerender(<ChannelLifecycleActions {...props} runStatus="STOPPED" />);
		expect(
			screen.getByRole("button", { name: "Start a new run" }),
		).toBeEnabled();
		expect(
			screen.queryByRole("button", { name: "Cancelling start" }),
		).toBeNull();
	});
});

describe("startup cancellation generation and failure recovery", () => {
	it("does not send a delayed cancel to a newer generation", async () => {
		let finish!: (value: unknown) => void;
		apiFetch.mockImplementation(async (url: string, options?: RequestInit) => {
			if (url === "/api/auth/session")
				return {
					mode: "password",
					configured: true,
					authenticated: true,
					loginKind: "password-form",
				};
			if (!options) return { liveEffectFenceVersion: 6 };
			if (JSON.parse(String(options.body)).action === "start")
				return new Promise((resolve) => {
					finish = resolve;
				});
			throw new Error("Unexpected cancel POST");
		});
		wrap(
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				status="STOPPED"
				hasEncoding
				generation={4}
				runId={RUN_ID}
			/>,
		);
		await userEvent.click(
			screen.getByRole("button", { name: "Start a new run" }),
		);
		await userEvent.click(
			await screen.findByRole("button", { name: "Cancel start" }),
		);
		await screen.findByRole("alert");
		expect(
			apiFetch.mock.calls.filter(
				(c) => c[1] && JSON.parse(String(c[1].body)).action === "cancel-start",
			),
		).toHaveLength(0);
		finish({ status: "PROVISIONING" });
	});
	it("restores Start after both Start and cancellation fail without a server claim", async () => {
		let fail!: (error: Error) => void;
		let reads = 0;
		apiFetch.mockImplementation(async (url: string, options?: RequestInit) => {
			if (url === "/api/auth/session")
				return {
					mode: "password",
					configured: true,
					authenticated: true,
					loginKind: "password-form",
				};
			if (!options) {
				if (++reads === 1) throw new Error("GET temporarily unavailable");
				return { liveEffectFenceVersion: 4 };
			}
			if (JSON.parse(String(options.body)).action === "start")
				return new Promise((_resolve, reject) => {
					fail = reject;
				});
			throw new Error("Unexpected cancel POST");
		});
		wrap(
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				status="STOPPED"
				hasEncoding
				generation={4}
				runId={RUN_ID}
			/>,
		);
		await userEvent.click(
			screen.getByRole("button", { name: "Start a new run" }),
		);
		await userEvent.click(
			await screen.findByRole("button", { name: "Cancel start" }),
		);
		await screen.findByRole("alert");
		fail(new Error("START rejected before claim"));
		await waitFor(() =>
			expect(
				screen.getByRole("button", { name: "Start a new run" }),
			).toBeEnabled(),
		);
		expect(
			screen.queryByRole("button", { name: "Cancelling start" }),
		).not.toBeInTheDocument();
	});
	it("does not mislabel an ordinary STOPPING run as a startup cancellation", () => {
		wrap(
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				status="STOPPING"
				hasEncoding
				generation={4}
				runId={RUN_ID}
			/>,
		);
		expect(
			screen.queryByRole("button", { name: "Cancelling start" }),
		).not.toBeInTheDocument();
	});
});

describe("cancellation projection belongs to one run", () => {
	it.each([
		4, 5,
	])("restores lifecycle actions after another operator advances the run (generation=%s)", async (nextGeneration) => {
		apiFetch.mockImplementation(async (url: string) =>
			url === "/api/auth/session"
				? {
						mode: "password",
						configured: true,
						authenticated: true,
						loginKind: "password-form",
					}
				: { runId: RUN_ID, status: "STOPPING", cancellationRequested: true },
		);
		const view = wrap(
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				status="PROVISIONING"
				hasEncoding
				generation={4}
				runId={RUN_ID}
				runStatus="PROVISIONING"
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: "Cancel start" }));
		await screen.findByText("Start cancellation requested.");
		view.rerender(
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				status="RUNNING"
				hasEncoding
				generation={nextGeneration}
				runId="00000000-0000-4000-8000-0000000000c3"
			/>,
		);
		expect(screen.getByRole("button", { name: "Stop channel" })).toBeEnabled();
		expect(
			screen.getByRole("button", { name: "Restart channel" }),
		).toBeEnabled();
		expect(
			screen.queryByRole("button", { name: "Cancelling start" }),
		).not.toBeInTheDocument();
	});
	it("does not let a late cancellation response hide controls for the next run", async () => {
		let finish!: (value: unknown) => void;
		apiFetch.mockImplementation(async (url: string) =>
			url === "/api/auth/session"
				? {
						mode: "password",
						configured: true,
						authenticated: true,
						loginKind: "password-form",
					}
				: new Promise((resolve) => {
						finish = resolve;
					}),
		);
		const view = wrap(
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				status="PROVISIONING"
				hasEncoding
				generation={4}
				runId={RUN_ID}
				runStatus="PROVISIONING"
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: "Cancel start" }));
		view.rerender(
			<ChannelLifecycleActions
				channelId={CHANNEL_ID}
				status="RUNNING"
				hasEncoding
				generation={5}
				runId="00000000-0000-4000-8000-0000000000c3"
			/>,
		);
		expect(screen.getByRole("button", { name: "Stop channel" })).toBeEnabled();
		finish({ runId: RUN_ID, status: "STOPPING", cancellationRequested: true });
		await waitFor(() =>
			expect(
				screen.queryByRole("button", { name: "Cancelling start" }),
			).not.toBeInTheDocument(),
		);
		expect(screen.getByRole("button", { name: "Stop channel" })).toBeEnabled();
	});
});
