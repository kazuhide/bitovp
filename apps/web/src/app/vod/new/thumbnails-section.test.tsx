import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { renderLocalized } from "@/test/render";
import { DEFAULT_WIZARD_STATE, type WizardState } from "./build-plan";
import { SpritesSection } from "./sprites-section";
import { ThumbnailsSection } from "./thumbnails-section";

function Harness() {
	const [state, setState] = useState<WizardState>({
		...DEFAULT_WIZARD_STATE,
		thumbnails: [
			{ key: "thumb1", streamKey: "v1", height: 360, positions: [0] },
		],
		sprites: [
			{
				key: "sprite1",
				streamKey: "v1",
				height: 90,
				width: 160,
				distance: 4,
				filename: "preview-%number%.jpg",
			},
		],
	});
	return (
		<>
			<div data-testid="thumbnail-fields">
				<ThumbnailsSection
					state={state}
					onPatch={(patch) => setState((s) => ({ ...s, ...patch }))}
				/>
			</div>
			<output data-testid="positions">
				{JSON.stringify(state.thumbnails?.[0]?.positions)}
			</output>
			<output data-testid="thumbnail-state">
				{JSON.stringify(state.thumbnails?.[0])}
			</output>
			<div data-testid="sprite-fields">
				<SpritesSection
					state={state}
					onPatch={(patch) => setState((s) => ({ ...s, ...patch }))}
				/>
			</div>
			<output data-testid="sprite-state">
				{JSON.stringify(state.sprites?.[0])}
			</output>
		</>
	);
}

describe("thumbnail position editing", () => {
	it("retains separators and fractional input while updating numeric plan positions", async () => {
		const user = userEvent.setup();
		renderLocalized(<Harness />);
		const input = screen.getByPlaceholderText("0, 10, 30");
		await user.type(input, ",");
		expect(input).toHaveValue("0,");
		await user.type(input, " 10.5, 30");
		expect(input).toHaveValue("0, 10.5, 30");
		expect(screen.getByTestId("positions")).toHaveTextContent("[0,10.5,30]");
		await user.tab();
		expect(input).toHaveValue("0, 10.5, 30");
	});

	it("normalizes a trailing comma on blur and allows clearing and re-entry", async () => {
		const user = userEvent.setup();
		renderLocalized(<Harness />);
		const input = screen.getByPlaceholderText("0, 10, 30");
		await user.clear(input);
		expect(screen.getByTestId("positions")).toHaveTextContent("[]");
		await user.type(input, "2.5, 8,");
		expect(input).toHaveValue("2.5, 8,");
		await user.tab();
		expect(input).toHaveValue("2.5, 8");
		expect(screen.getByTestId("positions")).toHaveTextContent("[2.5,8]");
	});

	it("pairs an interval with dimensions and aspect mode while omitting positions and unit", async () => {
		const user = userEvent.setup();
		renderLocalized(<Harness />);
		await user.selectOptions(screen.getByLabelText("Sampling"), "INTERVAL");
		const interval = screen.getByLabelText("Thumbnail interval (seconds)");
		await user.clear(interval);
		await user.type(interval, "4.5");
		const details = within(screen.getByTestId("thumbnail-fields"));
		await user.click(details.getByText("Advanced", { exact: true }));
		await user.type(details.getByLabelText("Width (px)"), "640");
		await user.selectOptions(details.getByLabelText("Aspect mode"), "CROP");
		expect(
			JSON.parse(screen.getByTestId("thumbnail-state").textContent ?? ""),
		).toEqual({
			key: "thumb1",
			streamKey: "v1",
			height: 360,
			width: 640,
			interval: 4.5,
			aspectMode: "CROP",
		});
	});

	it("keeps JPEG quality scoped to JPEG sprites and offers aspect mode for two dimensions", async () => {
		const user = userEvent.setup();
		renderLocalized(<Harness />);
		const details = within(screen.getByTestId("sprite-fields"));
		await user.click(details.getByText("Advanced", { exact: true }));
		await user.selectOptions(details.getByLabelText("Aspect mode"), "PAD");
		await user.type(details.getByLabelText("JPEG quality (%)"), "85");
		expect(
			JSON.parse(screen.getByTestId("sprite-state").textContent ?? ""),
		).toMatchObject({
			aspectMode: "PAD",
			jpegQuality: 85,
		});
	});
});
