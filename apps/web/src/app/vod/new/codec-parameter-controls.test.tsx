import { fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { renderWithQuery as render } from "@/test/render";
import {
	ColorConfigEditor,
	H264AdvancedEditor,
	H265AdvancedEditor,
} from "./rendition-editors";

describe("supported codec parameter controls", () => {
	it("offers non-HD color values and keeps an imported value visible", async () => {
		const onChange = vi.fn();
		render(
			<ColorConfigEditor
				idBase="color"
				value={{ colorSpace: "SMPTE170M", colorTransfer: "GAMMA22" }}
				onChange={onChange}
			/>,
		);
		expect(screen.queryByLabelText("Color space")).not.toBeInTheDocument();
		await userEvent.click(
			screen.getByText("Color config", { selector: "summary" }),
		);
		expect(await screen.findByLabelText("Color space")).toHaveValue(
			"SMPTE170M",
		);
		expect(screen.getByLabelText("Color transfer")).toHaveValue("GAMMA22");
		fireEvent.change(screen.getByLabelText("Color space"), {
			target: { value: "BT470BG" },
		});
		expect(onChange).toHaveBeenCalledWith({
			colorSpace: "BT470BG",
			colorTransfer: "GAMMA22",
		});
	});
	it("keeps input override controls collapsed and changes them independently of output signaling", async () => {
		const onChange = vi.fn();
		render(
			<ColorConfigEditor
				idBase="range"
				value={{ colorRange: "MPEG", inputColorRange: "JPEG" }}
				onChange={onChange}
			/>,
		);
		await userEvent.click(
			screen.getByText("Color config", { selector: "summary" }),
		);
		const inputOptions = await screen.findByText("Input color overrides", {
			selector: "summary",
		});
		expect(
			screen.queryByLabelText("Input color range"),
		).not.toBeInTheDocument();
		await userEvent.click(inputOptions);
		const input = await screen.findByLabelText("Input color range");
		expect(input).toHaveValue("JPEG");
		expect(screen.getByLabelText("Output color range")).toHaveValue("MPEG");
		fireEvent.change(input, { target: { value: "" } });
		expect(onChange).toHaveBeenCalledWith({
			colorRange: "MPEG",
			inputColorRange: undefined,
		});
	});
	it("offers H265 level without changing sibling settings", async () => {
		const onChange = vi.fn();
		render(
			<H265AdvancedEditor
				idBase="hevc"
				value={{ profile: "MAIN10" }}
				visionMetadataKeys={[]}
				onChange={onChange}
			/>,
		);
		await userEvent.click(
			screen.getByText("Advanced (H265)", { selector: "summary" }),
		);
		fireEvent.change(screen.getByLabelText("Level"), {
			target: { value: "L4_1" },
		});
		expect(onChange).toHaveBeenCalledWith({ profile: "MAIN10", level: "L4_1" });
	});
	it("uses enum choices for motion estimation and retains an imported unknown value", async () => {
		const onChange = vi.fn();
		render(
			<H264AdvancedEditor
				idBase="avc"
				value={{ motionEstimationMethod: "FUTURE_METHOD" }}
				onChange={onChange}
			/>,
		);
		await userEvent.click(
			screen.getByText("Advanced (H264)", { selector: "summary" }),
		);
		const control = screen.getByLabelText("Motion estimation");
		expect(control.tagName).toBe("SELECT");
		expect(control).toHaveValue("FUTURE_METHOD");
		fireEvent.change(control, { target: { value: "HEX" } });
		expect(onChange).toHaveBeenCalledWith({ motionEstimationMethod: "HEX" });
	});
});
