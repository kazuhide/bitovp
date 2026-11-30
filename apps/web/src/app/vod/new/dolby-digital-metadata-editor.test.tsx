import type { DolbyDigitalMetadata } from "@bitovp/core";
import { fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import { renderLocalized } from "@/test/render";
import { DolbyDigitalMetadataEditor } from "./dolby-digital-metadata-editor";

it("edits and clears dependent Dolby metadata from the collapsed form", async () => {
	const received = vi.fn();
	function Fixture() {
		const [value, setValue] = useState<DolbyDigitalMetadata>();
		return (
			<DolbyDigitalMetadataEditor
				idBase="audio"
				value={value}
				onChange={(next) => {
					setValue(next);
					received(next);
				}}
			/>
		);
	}
	renderLocalized(<Fixture />);
	const user = userEvent.setup();
	expect(screen.queryByLabelText("Loudness processing")).toBeNull();
	await user.click(screen.getByText("Dolby audio metadata"));
	const mode = await screen.findByLabelText("Loudness processing");
	expect(screen.queryByLabelText("Dialogue level (dBFS)")).toBeNull();
	expect(screen.queryByLabelText("Peak limit (dB)")).toBeNull();
	await user.selectOptions(mode, "CORRECTION");
	fireEvent.change(screen.getByLabelText("Dialogue level (dBFS)"), {
		target: { value: "-24" },
	});
	const peakLimit = screen.getByLabelText("Peak limit (dB)");
	expect(peakLimit).toHaveAttribute("min", "-8");
	expect(peakLimit).toHaveAttribute("max", "-0.1");
	fireEvent.change(peakLimit, {
		target: { value: "-2.5" },
	});
	const line = screen.getByLabelText("Line mode compression");
	const rf = screen.getByLabelText("RF mode compression");
	await user.selectOptions(line, "FILM_LIGHT");
	await user.selectOptions(rf, "SPEECH");
	await user.selectOptions(
		screen.getByLabelText("Dolby Surround EX signaling"),
		"ENABLED",
	);
	await user.selectOptions(
		screen.getByLabelText("Preferred stereo downmix"),
		"LT_RT",
	);
	await user.selectOptions(
		screen.getByLabelText("Lt/Rt center mix level"),
		"ZERO_DB",
	);
	expect(received).toHaveBeenLastCalledWith({
		loudnessControl: {
			mode: "CORRECTION",
			regulationType: "MANUAL",
			dialnorm: -24,
			peakLimit: -2.5,
		},
		preprocessing: {
			dynamicRangeCompression: { lineMode: "FILM_LIGHT", rfMode: "SPEECH" },
		},
		bitstreamInfo: { surroundExMode: "ENABLED" },
		downmixing: { preferredMode: "LT_RT", ltRtCenterMixLevel: "ZERO_DB" },
	});
	await user.selectOptions(mode, "");
	expect(screen.queryByLabelText("Dialogue level (dBFS)")).toBeNull();
	expect(screen.queryByLabelText("Peak limit (dB)")).toBeNull();
	await user.selectOptions(line, "");
	await user.selectOptions(rf, "");
	expect(received).toHaveBeenLastCalledWith({
		bitstreamInfo: { surroundExMode: "ENABLED" },
		downmixing: { preferredMode: "LT_RT", ltRtCenterMixLevel: "ZERO_DB" },
	});
});
