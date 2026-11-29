import { fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect, it } from "vitest";
import { renderLocalized } from "@/test/render";
import { followRenamedAudioKeys } from "./automatic-audio-packaging";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardMuxingKind,
	type WizardState,
} from "./build-plan";
import { MuxingsSection } from "./muxings-section";
import { addVodVideo, updateVodVideoHeight } from "./rendition-copy";

function Harness({
	kind = "TS",
	conditional = false,
}: {
	kind?: WizardMuxingKind;
	conditional?: boolean;
}) {
	const [state, setState] = useState<WizardState>({
		...DEFAULT_WIZARD_STATE,
		videos: [{ height: 360, bitrate: 300_000, muxing: { kind } }],
		audios: DEFAULT_WIZARD_STATE.audios.map((audio) =>
			conditional
				? {
						...audio,
						conditions: {
							attribute: "AUDIOSTREAMCOUNT",
							operator: "GREATER_THAN",
							value: "0",
						},
					}
				: audio,
		),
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

function fieldById(id: string) {
	const field = document.getElementById(id);
	if (!field) throw new Error(`Missing ${id}`);
	return field;
}

it("lets operators choose an omission policy only for an output with a conditional audio track", async () => {
	const user = userEvent.setup();
	renderLocalized(<Harness conditional />);
	const policy = "When a track fails its condition";
	expect(screen.queryByLabelText(policy)).not.toBeInTheDocument();
	await user.selectOptions(fieldById("wz-mx-v-0-muxaudio"), "a128");
	await user.click(screen.getByText("Conditional tracks"));
	await user.selectOptions(screen.getByLabelText(policy), "DROP_STREAM");
	let muxings = JSON.parse(
		screen.getByTestId("ts-muxings").textContent ?? "[]",
	);
	expect(muxings[0]).toMatchObject({
		streamConditionsMode: "DROP_STREAM",
		additionalStreamKeys: ["a128"],
	});
	await user.selectOptions(fieldById("wz-mx-v-0-muxaudio"), "");
	expect(screen.queryByLabelText(policy)).not.toBeInTheDocument();
	muxings = JSON.parse(screen.getByTestId("ts-muxings").textContent ?? "[]");
	expect(muxings[0]).not.toHaveProperty("streamConditionsMode");
});

it("authors VOD fMP4 compatibility settings in the output details", async () => {
	const user = userEvent.setup();
	renderLocalized(<Harness kind="FMP4" />);
	const summary = fieldById("wz-mx-v-0-minimumSegmentLength")
		.closest("details")
		?.querySelector("summary");
	if (!summary) throw new Error("Missing fMP4 compatibility section");
	await user.click(summary);
	for (const [field, value] of [
		["minimumSegmentLength", "1.125"],
		["initSegmentNameTemplate", "init_{rand_chars:8}.mp4"],
		["ptsAlignMode", "ALIGN_ZERO_NEGATIVE_CTO"],
		["writeDurationPerSample", "false"],
	] as const) {
		fireEvent.change(fieldById(`wz-mx-v-0-${field}`), { target: { value } });
	}
	expect(document.getElementById("wz-mx-v-0-initSegmentName")).toBeNull();
	expect(document.getElementById("wz-mx-a-0-ptsAlignMode")).toBeNull();
	const muxings = JSON.parse(
		screen.getByTestId("ts-muxings").textContent ?? "[]",
	);
	expect(muxings[0]).toMatchObject({
		kind: "FMP4",
		minimumSegmentLength: 1.125,
		initSegmentNameTemplate: "init_{rand_chars:8}.mp4",
		ptsAlignMode: "ALIGN_ZERO_NEGATIVE_CTO",
		writeDurationPerSample: false,
	});
});

it("keeps Broadcast TS timing and per-track PES alignment through rendition rekeying", async () => {
	const user = userEvent.setup();
	renderLocalized(<Harness kind="BROADCAST_TS" />);
	await user.selectOptions(fieldById("wz-mx-v-0-muxaudio"), "a128");
	await user.click(screen.getByText("MPEG-TS service settings"));
	for (const [key, value] of [
		["initialProgramClockReference", "0"],
		["initialPresentationTimeStamp", "90000"],
		["insertProgramClockRefOnPes", "false"],
		["alignPes-0", "true"],
		["alignPes-1", "false"],
	] as const) {
		fireEvent.change(fieldById(`wz-mx-v-0-transport-${key}`), {
			target: { value },
		});
	}
	await user.click(screen.getByRole("button", { name: "Retune audio" }));
	await user.click(screen.getByRole("button", { name: "Resize" }));
	const muxings = JSON.parse(
		screen.getByTestId("ts-muxings").textContent ?? "[]",
	);
	expect(muxings[0]).toMatchObject({
		kind: "BROADCAST_TS",
		configuration: {
			initialProgramClockReference: 0,
			initialPresentationTimeStamp: 90_000,
			insertProgramClockRefOnPes: false,
			trackAlignPes: { v720: true, a96: false },
		},
	});
});

it("shows field feedback for per-segment random tokens in a VOD init template", async () => {
	const user = userEvent.setup();
	renderLocalized(<Harness kind="FMP4" />);
	const input = fieldById("wz-mx-v-0-initSegmentNameTemplate");
	const summary = input.closest("details")?.querySelector("summary");
	if (!summary) throw new Error("Missing fMP4 compatibility section");
	await user.click(summary);
	fireEvent.change(input, {
		target: { value: "init_{segment_rand_chars:8}.mp4" },
	});
	expect(
		screen.getByText(
			"Use a filename with a {rand_chars:8} token, without directories.",
		),
	).toBeVisible();
});
