import {
	type LiveChannelPlan,
	type LiveInput,
	liveChannelPlanSchema,
} from "@bitovp/core";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	buildLiveChannelPlan,
	DEFAULT_LIVE_WIZARD_STATE,
} from "@/app/live/new/build-live-plan";
import { SESSION_QUERY_KEY } from "@/lib/auth/use-session";
import { OPERATOR_SESSION, renderWithQuery } from "@/test/render";
import { ChannelSendControls } from "./channel-send-controls";
import type { CurrentTarget } from "./current-send-target";
import { ProtectedStreamKey } from "./protected-stream-key";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/lib/api", () => ({ apiFetch: request }));
const account = "40000000-0000-4000-8000-000000000001";
const encoding = "40000000-0000-4000-8000-000000000002";
const id = "40000000-0000-4000-8000-000000000003";
const other = "40000000-0000-4000-8000-000000000004";
const value = "synthetic.private.example";
const metadata = {
	id,
	type: "TEMPORARY",
	status: "ASSIGNED",
	assignedEncodingId: encoding,
	assignedIngestPointId: "pointA",
};
const key = { ...metadata, value };
const page = { offset: 0, totalCount: 1, items: [metadata] };
const fixed: LiveInput = {
	key: "main",
	kind: "REDUNDANT_RTMP",
	name: "Fixed",
	staticIngestPoints: [
		{ name: "primary", streamKeyConfiguration: { type: "GENERATE" } },
	],
};
const staticPlan: LiveChannelPlan = liveChannelPlanSchema.parse({
	...buildLiveChannelPlan({
		...DEFAULT_LIVE_WIZARD_STATE,
		name: "send",
		output: {
			...DEFAULT_LIVE_WIZARD_STATE.output,
			credentialId: account,
			bucket: "sample-output",
		},
		start: {
			...DEFAULT_LIVE_WIZARD_STATE.start,
			streamKey: "PlaceholderStart",
		},
	}),
	liveInput: fixed,
});
const airing: CurrentTarget = {
	state: "ready",
	ip: "192.0.2.1",
	accountId: account,
	encodingId: encoding,
	scope: "run-1",
};
const props = {
	plan: staticPlan,
	airing,
	cpuOnly: true,
	connected: false,
	current: () => true,
};
const fetchData = vi.fn();
const reveal = vi.fn();
const writeText = vi.fn();
const button = (name: string) => screen.getByRole("button", { name });
const show = "Show stream key";
const open = "Open destination and sending instructions";
const cpu = "In this environment, send video from OBS or FFmpeg.";
function withInput(liveInput: LiveInput) {
	return { ...staticPlan, liveInput };
}
function mounted() {
	return renderWithQuery(<ChannelSendControls {...props} />);
}
beforeEach(() => {
	fetchData.mockReset().mockImplementation(async () => Response.json(page));
	vi.stubGlobal("fetch", fetchData);
	reveal.mockReset().mockResolvedValue(key);
	request
		.mockReset()
		.mockImplementation(async (path: string, options: RequestInit) =>
			path === "/api/auth/session" ? OPERATOR_SESSION : reveal(path, options),
		);
	writeText.mockReset().mockResolvedValue(undefined);
	Object.defineProperty(navigator, "clipboard", {
		configurable: true,
		value: { writeText },
	});
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	Reflect.deleteProperty(navigator, "clipboard");
});

describe("external send controls", () => {
	it("offers OBS first, then bounded FFmpeg templates, without fetching any key value", async () => {
		const view = mounted();
		await screen.findByRole("button", { name: show });
		expect(screen.getByText(cpu)).toBeInTheDocument();
		expect(screen.getByText(id)).toBeInTheDocument();
		await act(async () => {
			fireEvent.click(button("Copy ID"));
		});
		expect(writeText).toHaveBeenCalledWith(id);
		fireEvent.click(button(open));
		expect(screen.getByText("OBS Studio (recommended)")).toBeInTheDocument();
		fireEvent.click(button("FFmpeg test signal"));
		expect(screen.queryByRole("textbox")).toBeNull();
		fireEvent.change(screen.getByLabelText("Terminal shell"), {
			target: { value: "cmd" },
		});
		expect(screen.queryByRole("textbox")).toBeNull();
		fireEvent.change(screen.getByLabelText("Terminal shell"), {
			target: { value: "bash" },
		});
		const template = "Copy command template";
		const text = screen.getByRole("textbox", {
			name: template,
		}) as HTMLTextAreaElement;
		expect(text.value).toContain(
			"rtmps://live-input.bitmovin.com/live/<STREAM_KEY>",
		);
		expect(text.value).toContain("-t 300");
		fireEvent.change(screen.getByLabelText("Signal duration"), {
			target: { value: "120" },
		});
		fireEvent.change(screen.getByLabelText("Test pattern"), {
			target: { value: "testsrc" },
		});
		await act(async () => {
			fireEvent.click(button(template));
		});
		expect(writeText).toHaveBeenLastCalledWith(
			expect.stringContaining("-t 120"),
		);
		expect(writeText).toHaveBeenLastCalledWith(
			expect.stringContaining("testsrc=size="),
		);
		expect(reveal).not.toHaveBeenCalled();
		expect(fetchData).toHaveBeenCalledTimes(1);
		for (const secret of [value, "PlaceholderStart"]) {
			expect(view.container.innerHTML).not.toContain(secret);
			expect(JSON.stringify(writeText.mock.calls)).not.toContain(secret);
		}
	});
	it("keeps separate stop guidance by the actual sending instructions", async () => {
		renderWithQuery(
			<>
				<section id="sec-actions" aria-label="Actions" tabIndex={-1} />
				<ChannelSendControls {...props} />
			</>,
		);
		fireEvent.click(await screen.findByRole("button", { name: open }));
		expect(screen.getByText(/channel keeps running/)).toBeInTheDocument();
		expect(screen.queryByLabelText("Terminal shell")).toBeNull();
		fireEvent.click(button("Go to stop controls"));
		expect(screen.getByRole("region", { name: "Actions" })).toHaveFocus();
		expect(writeText).not.toHaveBeenCalled();
	});
	it("keeps guidance optional on GPUs and removes stale copies on point changes", async () => {
		let current = true;
		const plan = withInput({
			kind: "REDUNDANT_RTMP",
			key: "main",
			name: "Candidates",
			ingestPoints: [
				{ applicationName: "same", streamKey: value },
				{ applicationName: "same", streamKey: "other" },
			],
		});
		const inputs = { ...props, plan, cpuOnly: false, current: () => current };
		const view = renderWithQuery(<ChannelSendControls {...inputs} />);
		await screen.findByRole("button", { name: open });
		expect(screen.queryByText(cpu)).toBeNull();
		fireEvent.click(button(open));
		fireEvent.click(button("FFmpeg test signal"));
		fireEvent.change(screen.getByLabelText("Terminal shell"), {
			target: { value: "bash" },
		});
		expect(view.container.innerHTML).not.toContain(value);
		current = false;
		fireEvent.click(button("Copy command template"));
		expect(writeText).not.toHaveBeenCalled();
		expect(
			screen.getByText(/destination could not be verified/),
		).toBeInTheDocument();
		view.rerender(<ChannelSendControls {...inputs} selected={[1]} />);
		expect(screen.queryByRole("textbox")).toBeNull();
		fireEvent.click(button(open));
		expect(screen.getByText(/candidate is unchecked/)).toBeInTheDocument();
		fireEvent.change(screen.getByLabelText("Input to test"), {
			target: { value: "1" },
		});
		expect(
			screen.getByText(/RTMP sends them without encryption/),
		).toBeInTheDocument();
		expect(fetchData).not.toHaveBeenCalled();
	});
	it("offers OBS preflight only before start and explains pull inputs without a CPU push prompt", async () => {
		const view = renderWithQuery(
			<ChannelSendControls
				{...props}
				airing={{ state: "pending", reasonKey: "liveSend.wait" }}
			/>,
		);
		fireEvent.click(await screen.findByRole("button", { name: open }));
		expect(screen.getByText(/Wait for key assignment/)).toBeInTheDocument();
		expect(screen.queryByText("FFmpeg test signal")).toBeNull();
		view.rerender(
			<ChannelSendControls
				{...props}
				plan={withInput({
					kind: "HLS",
					key: "main",
					name: "HLS",
					url: "private.invalid",
				})}
			/>,
		);
		expect(
			screen.getByText(/pulls from the configured HLS/),
		).toBeInTheDocument();
		expect(screen.queryByText(cpu)).toBeNull();
		expect(fetchData).not.toHaveBeenCalled();
	});
	it("does not issue any operation to a viewer or an unverified principal", async () => {
		request.mockResolvedValue({ ...OPERATOR_SESSION, role: "VIEWER" });
		const view = mounted();
		await waitFor(() =>
			expect(view.client.getQueryState(SESSION_QUERY_KEY)?.status).toBe(
				"success",
			),
		);
		expect(screen.queryByRole("button")).toBeNull();
		expect(fetchData).not.toHaveBeenCalled();
	});
	it("drops a revealed reservation on new point evidence and blocks a same-encoding swap", async () => {
		const plan = withInput({
			...fixed,
			staticIngestPoints: [
				{
					name: "primary",
					streamKeyConfiguration: { type: "ASSIGN", streamKeyId: id },
				},
				{
					name: "backup",
					streamKeyConfiguration: { type: "ASSIGN", streamKeyId: other },
				},
			],
		});
		const assigned = { ...metadata, type: "RESERVED" };
		const first = { ...assigned, assignedIngestPointId: "pointB" };
		const second = { ...assigned, id: other };
		fetchData.mockImplementation(async (_path, opts) =>
			Response.json(JSON.parse(opts.body).streamKeyId === id ? first : second),
		);
		reveal.mockResolvedValue({ ...first, value });
		const view = renderWithQuery(
			<ChannelSendControls {...props} plan={plan} />,
		);
		const buttons = await screen.findAllByRole("button", { name: show });
		expect(buttons).toHaveLength(2);
		expect(screen.queryByText(/primary|backup/)).toBeNull();
		fireEvent.click(buttons[0] as HTMLElement);
		await screen.findByDisplayValue(value);
		view.rerender(
			<ChannelSendControls
				{...props}
				plan={plan}
				assignedPoints={{ [id]: "pointA", [other]: "pointB" }}
			/>,
		);
		expect(screen.queryByDisplayValue(value)).toBeNull();
		await screen.findByText(/Check the account and encoding/);
		expect(screen.queryByRole("button", { name: show })).toBeNull();
		expect(screen.queryByText(cpu)).toBeNull();
		expect(writeText).not.toHaveBeenCalled();
		view.rerender(
			<ChannelSendControls
				{...props}
				plan={plan}
				assignedPoints={{ [id]: "pointB", [other]: "pointA" }}
			/>,
		);
		await screen.findByText("Input 1 primary");
		expect(screen.getByText("Input 2 backup")).toBeInTheDocument();
		view.rerender(
			<ChannelSendControls {...props} plan={plan} assignedPoints={null} />,
		);
		await screen.findByText(/Check the account and encoding/);
		expect(screen.queryByRole("button", { name: show })).toBeNull();
		expect(reveal).toHaveBeenCalledOnce();
	});
	it("never assigns A and B by the order of two temporary keys", async () => {
		const plan = withInput({
			...fixed,
			staticIngestPoints: [
				{ name: "primary", streamKeyConfiguration: { type: "GENERATE" } },
				{ name: "backup", streamKeyConfiguration: { type: "GENERATE" } },
			],
		});
		fetchData.mockResolvedValueOnce(
			Response.json({
				...page,
				totalCount: 2,
				items: [
					{ ...metadata, id: other, assignedIngestPointId: "pointB" },
					metadata,
				],
			}),
		);
		renderWithQuery(<ChannelSendControls {...props} plan={plan} />);
		await screen.findByText(/cannot be matched to primary and backup/);
		expect(screen.queryByRole("button", { name: show })).toBeNull();
		expect(screen.queryByText(cpu)).toBeNull();
		expect(screen.getByText("Input A").parentElement).toHaveTextContent(id);
		expect(screen.getByText("Input B").parentElement).toHaveTextContent(other);
		fireEvent.click(screen.getByRole("checkbox"));
		expect(screen.getAllByRole("button", { name: show })).toHaveLength(2);
		expect(screen.getByText(cpu)).toBeInTheDocument();
		expect(reveal).not.toHaveBeenCalled();
	});
	it("rechecks without creating a key, stops after 2/4/8/16 seconds and respects Retry-After", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		fetchData.mockImplementation(async () =>
			Response.json({ offset: 0, totalCount: 0, items: [] }),
		);
		mounted();
		await screen.findByText(/Waiting for key assignment/);
		for (const [index, ms] of [2000, 4000, 8000, 16000].entries()) {
			await act(() => vi.advanceTimersByTimeAsync(ms));
			expect(fetchData).toHaveBeenCalledTimes(index + 2);
		}
		await act(() => vi.advanceTimersByTimeAsync(10000));
		expect(fetchData).toHaveBeenCalledTimes(5);
		fetchData.mockResolvedValueOnce(
			new Response(null, { status: 429, headers: { "Retry-After": "6" } }),
		);
		fireEvent.click(button("Recheck assignment"));
		await screen.findByText(/Too many requests/);
		expect(button("Recheck assignment")).toBeDisabled();
		const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
		fireEvent(document, new Event("visibilitychange"));
		expect(screen.queryByRole("button")).toBeNull();
		hidden.mockReturnValue(false);
		fireEvent(document, new Event("visibilitychange"));
		await screen.findByText(/Too many requests/);
		await act(() => vi.advanceTimersByTimeAsync(5000));
		expect(fetchData).toHaveBeenCalledTimes(6);
		await act(() => vi.advanceTimersByTimeAsync(1000));
		expect(fetchData).toHaveBeenCalledTimes(7);
		expect(reveal).not.toHaveBeenCalled();
	});
});

describe("explicit, ephemeral stream key", () => {
	it("keeps the value out of query state and rechecks the binding immediately before copy", async () => {
		const view = mounted();
		fireEvent.click(await screen.findByRole("button", { name: show }));
		await screen.findByDisplayValue(value);
		expect(reveal).toHaveBeenCalledWith(
			`/api/live/stream-keys/${id}?bitmovinAccountId=${account}`,
			expect.objectContaining({ cache: "no-store" }),
		);
		expect(
			JSON.stringify(
				view.client
					.getQueryCache()
					.getAll()
					.map((q) => q.state),
			),
		).not.toContain(value);
		expect(view.client.getMutationCache().getAll()).toHaveLength(0);
		fetchData.mockResolvedValueOnce(Response.json(metadata));
		fireEvent.click(button("Copy stream key"));
		await waitFor(() => expect(writeText).toHaveBeenCalledWith(value));
		expect(reveal).toHaveBeenCalledTimes(1);
		fetchData.mockResolvedValueOnce(
			Response.json({ ...metadata, assignedIngestPointId: other }),
		);
		fireEvent.click(button("Copy stream key"));
		await screen.findByRole("alert");
		expect(screen.queryByDisplayValue(value)).toBeNull();
		expect(writeText).toHaveBeenCalledTimes(1);
	});
	it("rejects mismatched metadata and never echoes an error body", async () => {
		reveal
			.mockResolvedValueOnce({ ...key, assignedEncodingId: other })
			.mockRejectedValueOnce(new Error(value));
		const view = mounted();
		fireEvent.click(await screen.findByRole("button", { name: show }));
		await screen.findByRole("alert");
		expect(screen.queryByRole("button", { name: show })).toBeNull();
		expect(screen.queryByText(cpu)).toBeNull();
		fireEvent.click(button("Recheck assignment"));
		fireEvent.click(await screen.findByRole("button", { name: show }));
		await waitFor(() => expect(reveal).toHaveBeenCalledTimes(2));
		expect(view.container.innerHTML).not.toContain(value);
		expect(writeText).not.toHaveBeenCalled();
	});
	it("discards late GET responses after an A→B→A restart, even with the same encoding", async () => {
		const delayed = Promise.withResolvers<typeof key>();
		reveal.mockReturnValueOnce(delayed.promise);
		const view = mounted();
		fireEvent.click(await screen.findByRole("button", { name: show }));
		view.rerender(
			<ChannelSendControls {...props} airing={{ ...airing, scope: "run-2" }} />,
		);
		view.rerender(<ChannelSendControls {...props} />);
		await act(async () => delayed.resolve(key));
		expect(screen.queryByDisplayValue(value)).toBeNull();
		expect(reveal).toHaveBeenCalledTimes(1);
		expect(reveal.mock.calls[0]?.[1].signal.aborted).toBe(true);
	});
	it("discards late clipboard checks when changing account and clears on role loss", async () => {
		const delayed = Promise.withResolvers<Response>();
		const view = mounted();
		fireEvent.click(await screen.findByRole("button", { name: show }));
		await screen.findByDisplayValue(value);
		fetchData.mockReturnValueOnce(delayed.promise);
		fireEvent.click(button("Copy stream key"));
		view.rerender(
			<ChannelSendControls
				{...props}
				airing={{ ...airing, accountId: other, scope: "other" }}
			/>,
		);
		await act(async () => delayed.resolve(Response.json(metadata)));
		expect(writeText).not.toHaveBeenCalled();
		fireEvent.click(await screen.findByRole("button", { name: show }));
		await screen.findByDisplayValue(value);
		act(() =>
			view.client.setQueryData(SESSION_QUERY_KEY, {
				...OPERATOR_SESSION,
				role: "VIEWER",
			}),
		);
		await waitFor(() => expect(screen.queryByDisplayValue(value)).toBeNull());
		expect(screen.queryByRole("button")).toBeNull();
	});
	it("clears on hide, account change, visibility change or timeout, also in settings", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const view = renderWithQuery(
			<ProtectedStreamKey bitmovinAccountId={account} streamKeyId={id} />,
		);
		const openKey = async () => {
			fireEvent.click(await screen.findByRole("button"));
			await screen.findByDisplayValue(value);
		};
		await openKey();
		fireEvent.click(button("Hide stream key"));
		expect(screen.queryByDisplayValue(value)).toBeNull();
		await openKey();
		view.rerender(
			<ProtectedStreamKey bitmovinAccountId={other} streamKeyId={id} />,
		);
		expect(screen.queryByDisplayValue(value)).toBeNull();
		await openKey();
		const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
		fireEvent(document, new Event("visibilitychange"));
		expect(screen.queryByDisplayValue(value)).toBeNull();
		hidden.mockReturnValue(false);
		fireEvent(document, new Event("visibilitychange"));
		await openKey();
		await act(() => vi.advanceTimersByTimeAsync(60_001));
		expect(screen.queryByDisplayValue(value)).toBeNull();
	});
	it("offers manual copying when the browser denies clipboard access", async () => {
		writeText.mockRejectedValueOnce(new Error(value));
		fetchData
			.mockResolvedValueOnce(Response.json(page))
			.mockResolvedValueOnce(Response.json(metadata));
		mounted();
		fireEvent.click(await screen.findByRole("button", { name: show }));
		await screen.findByDisplayValue(value);
		fireEvent.click(button("Copy stream key"));
		await screen.findByText(/copy it manually/);
		expect(screen.getByDisplayValue(value)).toHaveAttribute("readonly");
	});
});
