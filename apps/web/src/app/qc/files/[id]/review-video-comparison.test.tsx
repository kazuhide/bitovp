import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { IntervalTransport } from "@/app/qc/[id]/banding-interval-player";
import { renderWithQuery } from "@/test/render";
import { ReviewVideoComparison } from "./review-video-comparison";

const apiFetch = vi.fn();
const connect = vi.fn();
vi.mock("@/lib/api", async (original) => ({
	...(await original<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));
vi.mock("./review-video-transport", () => ({
	connectReviewVideos: (...args: unknown[]) => connect(...args),
}));

const props = {
	organizationId: "20000000-0000-4000-8000-000000000001",
	jobId: "20000000-0000-4000-8000-000000000002",
	findingId: "20000000-0000-4000-8000-000000000003",
	inputId: "20000000-0000-4000-8000-000000000004",
	start: 2,
	end: 3,
	onClose: vi.fn(),
	onPosition: vi.fn(),
	transport: createRef<IntervalTransport>(),
};
const descriptor = {
	inputGrant: "a",
	inputAudio: 1,
	outputAudio: 1,
	outputGrant: "b",
	range: { startSeconds: 0, endSeconds: 5 },
	frameGrid: null,
};
const path = `/api/file-qc/jobs/${props.jobId}/findings/${props.findingId}/preview?compare=${props.inputId}`;
beforeEach(() => {
	apiFetch.mockReset();
	connect.mockReset();
});

it("requests separate bound sources after retry and keeps time controls without a measured cadence", async () => {
	const user = userEvent.setup();
	apiFetch
		.mockRejectedValueOnce(new Error("expired"))
		.mockResolvedValueOnce(descriptor);
	const dispose = vi.fn(),
		seek = vi.fn(() => true);
	connect.mockImplementation((_a, _b, _data, _range, _initial, report) => {
		report({
			status: "paused",
			seconds: 2,
			deltaMs: null,
			origins: { input: 0, output: 0 },
		});
		return { setLoop: vi.fn(), dispose, seek };
	});
	const view = renderWithQuery(<ReviewVideoComparison {...props} />);
	expect(await screen.findByRole("alert")).toHaveTextContent(/output preview/);
	expect(connect).not.toHaveBeenCalled();
	await user.click(screen.getByRole("button", { name: "Reload" }));
	await screen.findByText(/shared measured cadence/);
	for (const name of ["Input video", "Output video"])
		expect(screen.getByLabelText(name)).toHaveAttribute("preload", "auto");
	expect(
		screen.queryByRole("button", { name: "Next frame" }),
	).not.toBeInTheDocument();
	expect(apiFetch).toHaveBeenCalledTimes(2);
	const org = `expectedOrganizationId=${props.organizationId}`;
	expect(apiFetch).toHaveBeenLastCalledWith(
		`${path}&${org}`,
		expect.objectContaining({ signal: expect.any(AbortSignal) }),
	);
	expect(connect.mock.calls[0]?.[2]).toMatchObject({
		input: `${path}&side=input&grant=a&${org}`,
		output: `${path}&side=output&grant=b&${org}`,
	});
	expect(props.transport.current?.seek(4)).toBe(true);
	expect(seek).toHaveBeenCalledWith(4);
	view.unmount();
	expect(dispose).toHaveBeenCalledTimes(1);
	expect(props.transport.current).toBeNull();
});

it.each([
	{ range: { startSeconds: 2.1, endSeconds: 4 } },
	{ range: { startSeconds: 0, endSeconds: 5.001 } },
	{ inputGrant: "b" },
])("rejects an inconsistent comparison descriptor %j before any media load", async (override) => {
	apiFetch.mockResolvedValueOnce({ ...descriptor, ...override });
	renderWithQuery(<ReviewVideoComparison {...props} />);
	await screen.findByRole("alert");
	expect(connect).not.toHaveBeenCalled();
});

it("aborts the pending pair on close and never loads late results", async () => {
	const pending = Promise.withResolvers<typeof descriptor>();
	apiFetch.mockReturnValueOnce(pending.promise);
	const view = renderWithQuery(<ReviewVideoComparison {...props} />);
	await waitFor(() => expect(apiFetch).toHaveBeenCalledOnce());
	const signal = apiFetch.mock.calls[0]?.[1].signal;
	view.unmount();
	expect(signal.aborted).toBe(true);
	pending.resolve(descriptor);
	await pending.promise;
	expect(connect).not.toHaveBeenCalled();
});

it("keeps millisecond scrubber bounds exclusive across fractional-second rounding", async () => {
	const range = { startSeconds: 2.003 - 2, endSeconds: 4.001 };
	apiFetch.mockResolvedValueOnce({ ...descriptor, range });
	const seek = vi.fn(() => true);
	connect.mockReturnValue({ setLoop: vi.fn(), dispose: vi.fn(), seek });
	renderWithQuery(<ReviewVideoComparison {...props} start={2.003} end={3} />);
	const slider = await screen.findByRole("slider", {
		name: "Comparison position",
	});
	expect(slider).toHaveAttribute("min", "3");
	expect(slider).toHaveAttribute("max", "4000");
});

it("starts a full comparison without findings, changing both rates but auditioning only one side", async () => {
	const user = userEvent.setup();
	apiFetch.mockResolvedValue(descriptor);
	connect.mockReturnValue({
		setLoop: vi.fn(),
		dispose: vi.fn(),
		seek: vi.fn(),
	});
	renderWithQuery(
		<ReviewVideoComparison {...props} findingId={undefined} end={undefined} />,
	);
	const input = (await screen.findByLabelText(
		"Input video",
	)) as HTMLVideoElement;
	const output = screen.getByLabelText("Output video") as HTMLVideoElement;
	expect(apiFetch).toHaveBeenCalledWith(
		`/api/file-qc/jobs/${props.jobId}/preview?compare=${props.inputId}&expectedOrganizationId=${props.organizationId}`,
		expect.objectContaining({ headers: { "X-QC-Review": "1" } }),
	);
	expect(connect.mock.calls[0]?.[4]).toBe(props.start);
	await user.selectOptions(screen.getByLabelText("Playback speed"), "0.25");
	expect(input.playbackRate).toBe(0.25);
	expect(output.playbackRate).toBe(0.25);
	await user.click(screen.getByRole("button", { name: "Input audio" }));
	expect([input.muted, output.muted]).toEqual([false, true]);
	await user.click(screen.getByRole("button", { name: "Output audio" }));
	expect([input.muted, output.muted]).toEqual([true, false]);
});

it("retires the active speaker when switching tracks and hides a missing input match", async () => {
	const user = userEvent.setup();
	apiFetch
		.mockResolvedValueOnce(descriptor)
		.mockResolvedValueOnce({ ...descriptor, inputAudio: null, outputAudio: 2 });
	const dispose = vi.fn();
	connect.mockReturnValue({ setLoop: vi.fn(), dispose, seek: vi.fn() });
	const view = renderWithQuery(
		<ReviewVideoComparison {...props} audioStream={1} />,
	);
	await user.click(await screen.findByRole("button", { name: "Output audio" }));
	expect(screen.getByRole("button", { name: "Output audio" })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	view.rerender(<ReviewVideoComparison {...props} audioStream={2} />);
	await waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
	expect(dispose).toHaveBeenCalledOnce();
	expect(screen.queryByRole("button", { name: "Input audio" })).toBeNull();
	expect(screen.getByRole("button", { name: "Output audio" })).toHaveAttribute(
		"aria-pressed",
		"false",
	);
	expect(
		(screen.getByLabelText("Output video") as HTMLVideoElement).muted,
	).toBe(true);
	expect(apiFetch.mock.calls[1]?.[0]).toContain("&audioStream=2&");
	expect(connect.mock.calls[1]?.[2].input).toContain(
		"&audioStream=2&side=input",
	);
	expect(connect.mock.calls[1]?.[2].output).toContain(
		"&audioStream=2&side=output",
	);
});
