import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { renderWithQuery } from "@/test/render";
import { ReviewTimeline } from "./review-timeline";

const apiFetch = vi.fn();
vi.mock("@/lib/api", async (original) => ({
	...(await original<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));
const inputId = "20000000-0000-4000-8000-000000000003";
const outputId = "20000000-0000-4000-8000-000000000001";
const reference = {
	inputId,
	outputId,
	outputTrack: 0,
	organizationId: "20000000-0000-4000-8000-000000000002",
};
const point = (atMs: number, value: number) => ({
	atMs,
	momentaryCentiLufs: value,
	shortTermCentiLufs: null,
	integratedCentiLufs: null,
});
const output = {
	track: 0,
	streamIndex: 1,
	durationMs: 3000,
	partial: false,
	loudness: [point(800, -2310), point(1800, -2200), point(2800, -6000)],
	phase: [{ atMs: 0, correlationMilli: 0 }],
};
const tracks = [
	{ ordinal: 0, stream: 1 },
	{ ordinal: 2, stream: 5 },
];
const input = {
	...output,
	track: 2,
	streamIndex: 5,
	partial: true,
	loudness: [point(850, -1310), point(1800, -2400)],
};
const view = {
	view: {
		interval: null,
		domain: { from: 0, to: 3000 },
		zoom: false,
		withContext: false,
		setZoom: vi.fn(),
	},
	reference,
	items: [],
	tracks: [],
	data: output,
	cursor: 0,
	choose: vi.fn(),
	durationMs: 3000,
	select: vi.fn(),
	failed: false,
	loading: false,
};
const button = (name: string | RegExp) => screen.getByRole("button", { name });

it("reads the linked input only on demand and requires a track when ambiguous", async () => {
	const user = userEvent.setup();
	const seek = vi.fn();
	apiFetch
		.mockReset()
		.mockResolvedValueOnce({ referenceQcJobId: inputId, tracks, audio: null })
		.mockResolvedValueOnce({ referenceQcJobId: inputId, tracks, audio: input });
	const { rerender } = renderWithQuery(
		<ReviewTimeline {...view} seek={seek} />,
	);
	expect(apiFetch).not.toHaveBeenCalled();
	await user.click(button("Compare with input"));
	const chooser = await screen.findByRole("combobox", {
		name: "Input audio stream",
	});
	expect(chooser).toHaveValue("");
	expect(screen.getByText("-23.1 LUFS")).toBeVisible();
	expect(apiFetch.mock.calls.map(([url]) => url)).toEqual([
		`/api/file-qc/jobs/${outputId}?series=reference`,
	]);
	await user.selectOptions(chooser, "2");
	expect(await screen.findByText("Different sample times")).toBeVisible();
	expect(screen.getByText("Partial input measurements")).toBeVisible();
	expect(apiFetch.mock.calls[1]?.[0]).toBe(
		`/api/file-qc/jobs/${outputId}?series=reference&track=2`,
	);
	await user.click(button(/Jump to largest change/));
	expect(seek).toHaveBeenCalledExactlyOnceWith(1800);
	rerender(<ReviewTimeline {...view} cursor={1800} seek={seek} />);
	expect(screen.getByText("+2.00 LU")).toBeVisible();
	rerender(<ReviewTimeline {...view} cursor={2800} seek={seek} />);
	expect(screen.getByText("Both readings required")).toBeVisible();
	await user.click(button("Stereo phase"));
	rerender(<ReviewTimeline {...view} seek={seek} />);
	expect(screen.getByText("Same sample time")).toBeVisible();
	expect(screen.getByText("Output − input")).toHaveTextContent("0.000");
	rerender(
		<ReviewTimeline
			{...view}
			reference={{ ...reference, outputTrack: 1 }}
			seek={seek}
		/>,
	);
	expect(screen.queryByText("Same sample time")).not.toBeInTheDocument();
	expect(button("Compare with input")).toHaveAttribute("aria-pressed", "false");
});

it("keeps output available and can retry a mismatched reference without exposing its readings", async () => {
	const user = userEvent.setup();
	const receipt = {
		tracks: tracks.slice(1),
		audio: input,
		referenceQcJobId: inputId,
	};
	apiFetch
		.mockReset()
		.mockResolvedValueOnce({ ...receipt, referenceQcJobId: outputId })
		.mockResolvedValueOnce({ ...receipt, audio: { ...input, streamIndex: 1 } })
		.mockResolvedValueOnce(receipt);
	const { rerender } = renderWithQuery(
		<ReviewTimeline {...view} seek={vi.fn()} />,
	);
	await user.click(button("Compare with input"));
	await screen.findByText("Input measurements unavailable");
	expect(screen.getByText("-23.1 LUFS")).toBeVisible();
	expect(screen.queryByText("-13.10 LUFS")).not.toBeInTheDocument();
	await user.click(button("Retry"));
	await screen.findByText("Input measurements unavailable");
	await user.click(button("Retry"));
	await screen.findByText("-13.10 LUFS");
	await user.click(button("Compare with input"));
	expect(screen.queryByText("-13.10 LUFS")).not.toBeInTheDocument();
	rerender(<ReviewTimeline {...view} reference={undefined} seek={vi.fn()} />);
	expect(
		screen.queryByRole("button", { name: "Compare with input" }),
	).not.toBeInTheDocument();
});
