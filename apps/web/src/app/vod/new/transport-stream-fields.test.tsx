import { fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect, it } from "vitest";
import { renderLocalized } from "@/test/render";
import { followRenamedAudioKeys } from "./automatic-audio-packaging";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardState,
} from "./build-plan";
import { MuxingsSection } from "./muxings-section";
import { addVodVideo, updateVodVideoHeight } from "./rendition-copy";

function Harness() {
	const [state, setState] = useState<WizardState>({
		...DEFAULT_WIZARD_STATE,
		videos: [{ height: 360, bitrate: 300_000, muxing: { kind: "TS" } }],
	});
	return (
		<>
			<MuxingsSection
				state={state}
				credentials={[]}
				onPatch={(patch) => setState({ ...state, ...patch })}
			/>
			<button
				type="button"
				onClick={() =>
					setState({ ...state, ...updateVodVideoHeight(state, 0, 720) })
				}
			>
				Resize
			</button>
			<button
				type="button"
				onClick={() => {
					const audios = state.audios.map((audio) => ({
						...audio,
						bitrate: 96_000,
					}));
					setState({
						...state,
						...followRenamedAudioKeys(state, { videos: state.videos, audios }),
					});
				}}
			>
				Retune audio
			</button>
			<button
				type="button"
				onClick={() => setState({ ...state, ...addVodVideo(state, 0) })}
			>
				Copy video
			</button>
			<output data-testid="ts-muxings">
				{JSON.stringify(buildPlan(state).muxings)}
			</output>
		</>
	);
}

it("authors VOD segmented TS and carries PID assignments through ladder edits and copies", async () => {
	const user = userEvent.setup();
	renderLocalized(<Harness />);
	const videoAudio = document.getElementById("wz-mx-v-0-muxaudio");
	if (!videoAudio) throw new Error("Missing muxed audio selector");
	await user.selectOptions(videoAudio, "a128");
	const settings = screen.getByText("MPEG-TS service settings");
	expect(settings.closest("details")).not.toHaveAttribute("open");
	await user.click(settings);
	for (const [label, value] of [
		["Packet ID for v360", "256"],
		["Packet ID for a128", "257"],
		["Minimum segment length (seconds)", "1.5"],
	] as const) {
		fireEvent.change(screen.getByLabelText(label), { target: { value } });
	}
	await user.click(screen.getByRole("button", { name: "Retune audio" }));
	await user.click(screen.getByRole("button", { name: "Resize" }));
	await user.click(screen.getByRole("button", { name: "Copy video" }));
	const muxings = JSON.parse(
		screen.getByTestId("ts-muxings").textContent ?? "[]",
	);
	expect(muxings).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				kind: "TS",
				streamKey: "v720",
				additionalStreamKeys: ["a96"],
				minimumSegmentLength: 1.5,
				configuration: { streamPids: { v720: 256, a96: 257 } },
			}),
			expect.objectContaining({
				kind: "TS",
				streamKey: "v720-2",
				additionalStreamKeys: ["a96"],
				minimumSegmentLength: 1.5,
				configuration: { streamPids: { "v720-2": 256, a96: 257 } },
			}),
		]),
	);
});
