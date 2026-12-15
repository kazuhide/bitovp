import { fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { renderLocalized } from "@/test/render";
import type { VideoPosition } from "./review-video-transport";
import { VideoScopes } from "./video-scopes";

const sources = {
	input: "/preview?grant=hidden-a",
	output: "/preview?grant=hidden-b",
};
const position: VideoPosition = {
	status: "paused",
	seconds: 3,
	deltaMs: null,
	origins: { input: 0, output: 0 },
};
function video(url: string) {
	const element = document.createElement("video");
	const href = new URL(url, document.baseURI).href;
	Object.defineProperties(element, {
		src: { value: href },
		currentSrc: { value: href, configurable: true },
		videoWidth: { value: 1920 },
		videoHeight: { value: 1080 },
		readyState: { value: 2, configurable: true },
	});
	element.currentTime = 3;
	return { current: element };
}
function setup(locale: "en" | "ja" = "en") {
	const input = video(sources.input);
	const output = video(sources.output);
	const pixels = new Uint8ClampedArray(256 * 144 * 4).fill(255);
	const context = {
		drawImage: vi.fn(),
		getImageData: vi.fn(() => ({ data: pixels })),
		fillRect: vi.fn(),
		putImageData: vi.fn(),
		createImageData: () => ({ data: new Uint8ClampedArray(pixels.length) }),
	};
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
		context as unknown as CanvasRenderingContext2D,
	);
	const props = { input, output, position, sources };
	const view = renderLocalized(<VideoScopes {...props} />, locale);
	function change(next: Partial<typeof props>) {
		view.rerender(<VideoScopes {...props} {...next} />);
	}
	return {
		input: input.current,
		output: output.current,
		context,
		change,
		view,
	};
}
afterEach(() => {
	vi.restoreAllMocks();
});
function toggle() {
	fireEvent.click(screen.getByRole("button", { name: "Video scopes" }));
}
it("reads only the two paused previews on opt-in and changes source without resampling", async () => {
	const user = userEvent.setup();
	const { context, input, output, view } = setup();
	expect(screen.queryAllByRole("img")).toHaveLength(0);
	expect(context.drawImage).not.toHaveBeenCalled();
	await user.tab();
	await user.keyboard("{Enter}");
	expect(screen.getByRole("region", { name: "Video scopes" })).toBeVisible();
	expect(context.drawImage.mock.calls).toEqual([
		[input, 0, 0, 256, 144],
		[output, 0, 0, 256, 144],
	]);
	for (const name of ["Luma waveform", "RGB histogram", "A/B difference"])
		expect(screen.getByRole("img", { name })).toBeVisible();
	expect(screen.getByText(/Approximate 8-bit/)).toBeVisible();
	expect(screen.getByText("255–255")).toBeVisible();
	expect(
		screen.getByRole("button", { name: "Output", pressed: true }),
	).toBeVisible();
	await user.click(screen.getByRole("button", { name: "Input" }));
	expect(
		screen.getByRole("button", { name: "Input", pressed: true }),
	).toBeVisible();
	expect(context.drawImage).toHaveBeenCalledTimes(2);
	expect(view.container.innerHTML).not.toMatch(/hidden-[ab]|grant=/);
	toggle();
	expect(screen.queryAllByRole("img")).toHaveLength(0);
});

it.each([
	"playing",
	"seeking",
	"ended",
	"loading",
	"error",
] as const)("discards stale frames on %s and resamples only after a fresh pause", (status) => {
	const { change, context } = setup();
	toggle();
	change({ position: { ...position, status } });
	expect(screen.queryAllByRole("img")).toHaveLength(0);
	expect(context.drawImage).toHaveBeenCalledTimes(2);
	change({ position: { ...position, deltaMs: 0 } });
	expect(screen.getAllByRole("img")).toHaveLength(3);
});

it.each([
	"seeking",
	"play",
	"error",
	"emptied",
	"abort",
	"waiting",
	"loadstart",
	"resize",
])("invalidates on native %s before a transport update", (event) => {
	const { input } = setup();
	toggle();
	expect(screen.getAllByRole("img")).toHaveLength(3);
	fireEvent(input, new Event(event));
	expect(screen.queryAllByRole("img")).toHaveLength(0);
	expect(screen.getByRole("status")).toHaveTextContent("Could not sample");
});

it("matches elapsed time across different first presentations and clears on relative drift", () => {
	const { change, input, output, context } = setup();
	const aligned = {
		...position,
		seconds: 1,
		deltaMs: 0,
		origins: { input: 0.25, output: 0.125 },
	};
	input.currentTime = 1.25;
	output.currentTime = 1.125;
	change({ position: aligned });
	toggle();
	expect(screen.getAllByRole("img")).toHaveLength(3);
	output.currentTime += 0.003;
	fireEvent.timeUpdate(output);
	expect(screen.queryAllByRole("img")).toHaveLength(0);

	// Identical raw clocks can represent different elapsed positions.
	input.currentTime = output.currentTime = 1;
	change({ position: { ...aligned } });
	expect(screen.queryAllByRole("img")).toHaveLength(0);
	change({ position: { ...aligned, origins: null } });
	expect(screen.queryAllByRole("img")).toHaveLength(0);
	expect(context.drawImage).toHaveBeenCalledTimes(2);
});

it("refuses mismatched presented times, clocks, stale grants and an unreadable source", () => {
	const { change, input, output, context } = setup();
	toggle();
	change({ position: { ...position, deltaMs: 1 } });
	expect(screen.getByRole("status")).toHaveTextContent(/could not be matched/);
	input.currentTime = 3.003;
	change({ position: { ...position } });
	expect(screen.queryAllByRole("img")).toHaveLength(0);
	input.currentTime = 3.002;
	change({ position: { ...position } });
	expect(screen.getAllByRole("img")).toHaveLength(3);
	output.currentTime = 4;
	fireEvent.timeUpdate(output);
	expect(screen.queryAllByRole("img")).toHaveLength(0);
	output.currentTime = 3;
	change({ sources: { ...sources, input: "/new" } });
	expect(screen.queryAllByRole("img")).toHaveLength(0);
	Object.defineProperty(output, "readyState", { value: 1 });
	change({ sources });
	expect(screen.queryAllByRole("img")).toHaveLength(0);
	expect(context.drawImage).toHaveBeenCalledTimes(4);
});

it("never rounds away a nonzero difference on the common grid", () => {
	const { context } = setup();
	const pixels = new Uint8ClampedArray(256 * 144 * 4).fill(255);
	pixels[0] = 254;
	context.getImageData.mockReturnValueOnce({ data: pixels });
	toggle();
	expect(screen.getByText("<0.01")).toBeVisible();
});

it("reports a private read failure without exposing the browser error or drawing zeros", () => {
	const { context, view } = setup("ja");
	context.getImageData.mockImplementation(() => {
		throw new Error(sources.input);
	});
	fireEvent.click(screen.getByRole("button", { name: "映像スコープ" }));
	expect(screen.getByRole("status")).toHaveTextContent(
		"入力と出力のプレビューがそろいません",
	);
	expect(view.container.innerHTML).not.toContain("grant=");
	expect(screen.queryAllByRole("img")).toHaveLength(0);
});

it("removes a stale heat map before a changed source emits any media event", async () => {
	const { output } = setup();
	toggle();
	expect(screen.getAllByRole("img")).toHaveLength(3);
	output.setAttribute("src", "/changed");
	expect(await screen.findByRole("status")).toHaveTextContent(
		"Could not sample",
	);
	expect(screen.queryAllByRole("img")).toHaveLength(0);
});

it("discards the summary if a plotted canvas loses its context", () => {
	setup();
	toggle();
	fireEvent(
		screen.getByRole("img", { name: "A/B difference" }),
		new Event("contextlost"),
	);
	expect(screen.queryAllByRole("img")).toHaveLength(0);
	expect(screen.queryByText("255–255")).toBeNull();
	expect(screen.getByRole("status")).toHaveTextContent("Could not sample");
});
