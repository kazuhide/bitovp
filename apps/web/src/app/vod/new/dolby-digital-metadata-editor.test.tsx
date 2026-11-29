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
	await user.selectOptions(mode, "CORRECTION");
	fireEvent.change(screen.getByLabelText("Dialogue level (dBFS)"), {
		target: { value: "-24" },
	});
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
		},
		bitstreamInfo: { surroundExMode: "ENABLED" },
		downmixing: { preferredMode: "LT_RT", ltRtCenterMixLevel: "ZERO_DB" },
	});
	await user.selectOptions(mode, "");
	expect(screen.queryByLabelText("Dialogue level (dBFS)")).toBeNull();
	expect(received).toHaveBeenLastCalledWith({
		bitstreamInfo: { surroundExMode: "ENABLED" },
		downmixing: { preferredMode: "LT_RT", ltRtCenterMixLevel: "ZERO_DB" },
	});
});
