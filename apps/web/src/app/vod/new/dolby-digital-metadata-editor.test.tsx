import type { DolbyDigitalMetadata } from "@bitovp/core";
import { fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import { renderLocalized } from "@/test/render";
import {
	DolbyAtmosDrcEditor,
	DolbyDigitalMetadataEditor,
} from "./dolby-digital-metadata-editor";

it("edits and clears dependent Dolby metadata from the collapsed form", async () => {
	const received = vi.fn();
	function Fixture() {
		const [value, setValue] = useState<DolbyDigitalMetadata>();
		return (
			<DolbyDigitalMetadataEditor
				idBase="audio"
				channelLayout="CL_5_1"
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
	expect(screen.queryByLabelText("Dialogue intelligence")).toBeNull();
	await user.selectOptions(mode, "CORRECTION");
	await user.selectOptions(
		screen.getByLabelText("Dialogue intelligence"),
		"ENABLED",
	);
	const lfeFilter = screen.getByLabelText("LFE low-pass filter (120 Hz)");
	await user.selectOptions(lfeFilter, "ENABLED");
	await user.selectOptions(
		screen.getByLabelText("90-degree phase shift"),
		"DISABLED",
	);
	await user.selectOptions(
		screen.getByLabelText("3 dB attenuation"),
		"ENABLED",
	);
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
			dialogueIntelligence: "ENABLED",
		},
		preprocessing: {
			lfeLowPassFilter: "ENABLED",
			ninetyDegreePhaseShift: "DISABLED",
			threeDbAttenuation: "ENABLED",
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
	await user.selectOptions(lfeFilter, "");
	await user.selectOptions(screen.getByLabelText("90-degree phase shift"), "");
	await user.selectOptions(screen.getByLabelText("3 dB attenuation"), "");
	expect(received).toHaveBeenLastCalledWith({
		bitstreamInfo: { surroundExMode: "ENABLED" },
		downmixing: { preferredMode: "LT_RT", ltRtCenterMixLevel: "ZERO_DB" },
	});
});

it("sets and clears Dolby Evolution Framework control in the metadata editor", async () => {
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
	const user = userEvent.setup();
	renderLocalized(<Fixture />);
	await user.click(screen.getByText("Dolby audio metadata"));
	const field = screen.getByLabelText("Evolution Framework control");
	for (const value of ["ENABLED", "DISABLED"] as const) {
		await user.selectOptions(field, value);
		expect(field).toHaveValue(value);
		expect(received).toHaveBeenLastCalledWith({
			evolutionFrameworkControl: value,
		});
	}
	await user.selectOptions(field, "");
	expect(received).toHaveBeenLastCalledWith(undefined);
});

it("shows Atmos DRC only within its settings and offers AUTO", async () => {
	const onChange = vi.fn();
	renderLocalized(
		<DolbyAtmosDrcEditor
			idBase="atmos"
			value={undefined}
			onChange={onChange}
		/>,
	);
	const user = userEvent.setup();
	expect(screen.queryByLabelText("Line mode compression")).toBeNull();
	await user.click(screen.getByText("Dynamic range compression"));
	await user.selectOptions(
		screen.getByLabelText("Line mode compression"),
		"AUTO",
	);
	expect(onChange).toHaveBeenCalledWith({
		dynamicRangeCompression: { lineMode: "AUTO" },
	});
});
