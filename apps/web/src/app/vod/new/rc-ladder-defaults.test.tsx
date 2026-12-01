import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { renderWithQuery } from "@/test/render";
import {
	buildPlan,
	DEFAULT_WIZARD_QC,
	DEFAULT_WIZARD_STATE,
	type WizardState,
} from "./build-plan";
import { addVodAudio } from "./rendition-copy";
import { LadderSection } from "./wizard-sections";

function Harness({ initial }: { initial: WizardState }) {
	const [state, setState] = useState(initial);
	return (
		<>
			<LadderSection
				state={state}
				credentials={[]}
				onPatch={(patch) => setState((current) => ({ ...current, ...patch }))}
			/>
			<output data-testid="ladder-plan">
				{JSON.stringify(buildPlan(state))}
			</output>
		</>
	);
}

function plan() {
	return JSON.parse(screen.getByTestId("ladder-plan").textContent ?? "{}");
}

it("keeps codec, placement and input conditions independently reachable in a video card", async () => {
	const initial = structuredClone(DEFAULT_WIZARD_STATE);
	initial.videos = [
		{ height: 360, bitrate: 300_000, h264: { bframes: 2 } },
		{ height: 720, width: 1280, bitrate: 1_000_000 },
	];
	renderWithQuery(<Harness initial={initial} />);
	const settings = screen.getByRole("button", { name: /Video 1 settings$/ });
	const second = screen.getByRole("button", { name: /Video 2 settings$/ });
	expect(settings).toHaveTextContent("Advanced (H264)");
	const first = within(
		screen.getByRole("group", { name: "Video rendition 1" }),
	);
	const placement = first.getByText("Placement & extras", {
		selector: "summary",
	});
	const conditions = first.getByText("Input conditions", {
		selector: "summary",
	});
	expect(placement).toBeVisible();
	expect(conditions).toBeVisible();
	const placementPanel = placement.closest("details");
	if (!placementPanel) throw new Error("Missing video placement panel");
	const width = within(placementPanel).getByLabelText("Width (px)");
	expect(width).not.toBeVisible();
	expect(settings).toHaveAttribute("aria-expanded", "false");
	const id = settings.getAttribute("aria-controls");
	if (!id) throw new Error("Missing settings region");
	const region = document.getElementById(id);
	if (!region) throw new Error("Missing settings region");
	expect(region).not.toBeVisible();
	expect(within(region).queryByLabelText("B-frames")).toBeNull();
	fireEvent.click(settings);
	expect(region).toBeVisible();
	expect(within(region).getByLabelText("B-frames")).toBeVisible();
	expect(within(region).queryByText("Advanced (H264)")).toBeNull();
	expect(settings).toHaveAttribute("aria-expanded", "true");
	expect(second).toHaveAttribute("aria-expanded", "false");
	expect(region).not.toContainElement(placement);
	expect(region).not.toContainElement(conditions);
	fireEvent.click(placement);
	expect(width).toBeVisible();
	await userEvent.click(conditions);
	const inputPanel = conditions.closest("details");
	if (!inputPanel) throw new Error("Missing input condition panel");
	expect(
		await within(inputPanel).findByRole("button", { name: "Add condition" }),
	).toBeVisible();
	fireEvent.change(width, { target: { value: "640" } });
	fireEvent.click(screen.getByRole("button", { name: "Duplicate video 1" }));
	expect(plan().renditions[0]).toMatchObject({ width: 640, bframes: 2 });
	expect(plan().renditions[2]).toMatchObject({ width: 640, bframes: 2 });
});

describe("VOD Per-Title initial height", () => {
	it.each([
		false,
		true,
	])("preserves duplicate-height sibling identities, references and output paths (encrypted: %s)", (encrypted) => {
		const initial = structuredClone(DEFAULT_WIZARD_STATE);
		initial.videos = [
			{ height: 720, bitrate: 1_000_000 },
			{ height: 720, bitrate: 2_000_000 },
		];
		initial.thumbnails = [
			{ key: "thumb", streamKey: "v720_2000k", height: 90, positions: [0] },
		];
		initial.qc = {
			...DEFAULT_WIZARD_QC,
			vmaf: true,
			gate: {
				onFail: "BLOCK_MANIFESTS",
				rules: [
					{
						metric: "VMAF_MEAN",
						gte: 80,
						scope: "PER_RENDITION",
						renditions: ["v720_1000k", "v720_2000k"],
					},
				],
			},
		};
		if (encrypted)
			initial.drm = [
				{
					kind: "CENC",
					muxingKey: "v720_2000k",
					credentialId: "vault",
					kid: "kid",
				},
			];
		const before = buildPlan(initial);
		renderWithQuery(<Harness initial={initial} />);
		fireEvent.change(screen.getAllByLabelText("Stream mode")[0] as Element, {
			target: { value: "PER_TITLE_TEMPLATE" },
		});
		const after = plan();
		expect(
			after.renditions.slice(0, 2).map((row: { key: string }) => row.key),
		).toEqual(["v720_1000k", "v720_2000k"]);
		expect(after.thumbnails).toEqual(before.thumbnails);
		expect(after.qc.gate).toEqual(before.qc?.gate);
		expect(after.muxings[1]).toEqual(before.muxings[1]);
		expect(after.drm).toEqual(before.drm);
		expect(screen.getByLabelText("Video 1 height")).toHaveValue(null);
		expect(screen.getByLabelText("Video 2 height")).toHaveValue(720);
	});

	it.each([
		"ladder",
		"rendition",
	])("clears the Standard height from the %s mode control and keeps references valid", (control) => {
		const initial = structuredClone(DEFAULT_WIZARD_STATE);
		initial.thumbnails = [
			{ key: "thumb", streamKey: "v360", height: 90, positions: [0] },
		];
		renderWithQuery(<Harness initial={initial} />);
		if (control === "ladder")
			fireEvent.click(screen.getByRole("radio", { name: "Per-Title" }));
		else
			fireEvent.change(screen.getByLabelText("Stream mode"), {
				target: { value: "PER_TITLE_TEMPLATE" },
			});
		expect(screen.getByLabelText("Video 1 height")).toHaveValue(null);
		expect(plan().renditions[0]).toMatchObject({
			key: "v360",
			height: null,
			bitrate: null,
			mode: "PER_TITLE_TEMPLATE",
		});
		expect(plan().thumbnails[0].streamKey).toBe("v360");
		fireEvent.change(screen.getByLabelText("Video 1 height"), {
			target: { value: "720" },
		});
		expect(screen.getByLabelText("Video 1 height")).toHaveValue(720);
		expect(plan().renditions[0]).toMatchObject({ key: "v720", height: 720 });
		expect(plan().thumbnails[0].streamKey).toBe("v720");
	});

	it("preserves the height of existing Per-Title rows when the rest of a mixed ladder enters Per-Title", () => {
		const initial = structuredClone(DEFAULT_WIZARD_STATE);
		initial.videos.push({
			height: 1080,
			bitrate: null,
			extras: { mode: "PER_TITLE_TEMPLATE" },
		});
		renderWithQuery(<Harness initial={initial} />);
		fireEvent.click(screen.getByRole("radio", { name: "Per-Title" }));
		expect(screen.getByLabelText("Video 1 height")).toHaveValue(null);
		expect(screen.getByLabelText("Video 2 height")).toHaveValue(1080);
	});

	it("preserves a fixed-resolution Per-Title height", () => {
		renderWithQuery(
			<Harness initial={structuredClone(DEFAULT_WIZARD_STATE)} />,
		);
		fireEvent.change(screen.getByLabelText("Stream mode"), {
			target: { value: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION" },
		});
		expect(screen.getByLabelText("Video 1 height")).toHaveValue(360);
	});

	it("keeps an authored Per-Title height when removing a Standard sibling", () => {
		const initial = structuredClone(DEFAULT_WIZARD_STATE);
		initial.videos.push({
			height: 1080,
			bitrate: null,
			extras: { mode: "PER_TITLE_TEMPLATE" },
		});
		renderWithQuery(<Harness initial={initial} />);
		fireEvent.click(screen.getByLabelText("Remove video 1"));
		expect(screen.getByLabelText("Video 1 height")).toHaveValue(1080);
	});

	it("preserves an authored Per-Title height across codec changes and allows editing after returning to Standard", () => {
		const initial = structuredClone(DEFAULT_WIZARD_STATE);
		initial.videos = [
			{ height: 720, bitrate: null, extras: { mode: "PER_TITLE_TEMPLATE" } },
		];
		renderWithQuery(<Harness initial={initial} />);
		fireEvent.change(screen.getAllByLabelText("Codec")[0] as HTMLElement, {
			target: { value: "H265" },
		});
		expect(screen.getByLabelText("Video 1 height")).toHaveValue(720);
		fireEvent.click(screen.getByRole("radio", { name: "Standard" }));
		expect(screen.getByLabelText("Video 1 height")).toHaveValue(720);
		fireEvent.change(screen.getByLabelText("Video 1 height"), {
			target: { value: "540" },
		});
		expect(plan().renditions[0]).toMatchObject({ codec: "H265", height: 540 });
	});
});

describe("VOD default audio", () => {
	it("starts with AAC at 128 kbps, 48 kHz and CL_STEREO in the editor and plan", () => {
		renderWithQuery(
			<Harness initial={structuredClone(DEFAULT_WIZARD_STATE)} />,
		);
		expect(screen.getByLabelText("Audio 1 bitrate")).toHaveValue(128_000);
		expect(screen.getByLabelText("Audio 1 sample rate")).toHaveValue(48_000);
		expect(screen.getByLabelText("Channel layout")).toHaveValue("CL_STEREO");
		expect(
			plan().renditions.find((row: { codec: string }) => row.codec === "AAC"),
		).toMatchObject({
			codec: "AAC",
			bitrate: 128_000,
			rate: 48_000,
			channelLayout: "CL_STEREO",
		});
	});

	it("adds the same default audio when no rendition exists", () => {
		const initial = { ...structuredClone(DEFAULT_WIZARD_STATE), audios: [] };
		expect(addVodAudio(initial).audios[0]).toMatchObject({
			codec: "AAC",
			bitrate: 128_000,
			rate: 48_000,
			channelLayout: "CL_STEREO",
		});
	});

	it("copies authored audio settings without replacing them with defaults", () => {
		const initial: WizardState = {
			...structuredClone(DEFAULT_WIZARD_STATE),
			audios: [
				{
					codec: "AAC",
					bitrate: 96_000,
					rate: 44_100,
					channelLayout: "CL_MONO",
				},
			],
		};
		expect(addVodAudio(initial, 0).audios[1]).toMatchObject({
			codec: "AAC",
			bitrate: 96_000,
			rate: 44_100,
			channelLayout: "CL_MONO",
		});
		expect(initial.audios[0]?.rate).toBe(44_100);
	});
});
