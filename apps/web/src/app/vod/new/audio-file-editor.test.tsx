import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect, it } from "vitest";
import { renderWithQuery } from "@/test/render";
import { AudioFileEditor } from "./audio-file-editor";
import { defaultWizardAudioFile, type WizardAudioFile } from "./build-plan";

it("authors mono or stereo from the MP3 audio file details", async () => {
	function Editor() {
		const [audio, setAudio] = useState<WizardAudioFile>(defaultWizardAudioFile);
		return (
			<>
				<AudioFileEditor value={audio} onChange={setAudio} />
				<output>{JSON.stringify(audio)}</output>
			</>
		);
	}
	renderWithQuery(<Editor />);
	const user = userEvent.setup();
	await user.selectOptions(
		screen.getByRole("combobox", { name: "Audio file format" }),
		"MP3",
	);
	const layout = screen.getByRole<HTMLSelectElement>("combobox", {
		name: "Channel layout",
	});
	expect(Array.from(layout.options, (option) => option.value)).toEqual([
		"",
		"NONE",
		"MONO",
		"STEREO",
	]);
	await user.selectOptions(layout, "MONO");
	expect(
		JSON.parse(screen.getByRole("status").textContent ?? ""),
	).toMatchObject({ mode: "MP3", channelLayout: "MONO" });
	await user.selectOptions(layout, "STEREO");
	expect(
		JSON.parse(screen.getByRole("status").textContent ?? ""),
	).toMatchObject({ mode: "MP3", channelLayout: "STEREO" });
	await user.selectOptions(layout, "");
	expect(
		JSON.parse(screen.getByRole("status").textContent ?? ""),
	).not.toHaveProperty("channelLayout");
});
