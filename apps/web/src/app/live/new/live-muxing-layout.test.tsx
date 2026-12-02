import { compileLiveChannel, liveChannelPlanSchema } from "@bitovp/core";
import { fireEvent, screen, within } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { mergeWizardDraft, projectWizardDraft } from "@/lib/wizard-draft";
import { renderLocalized, renderWithQuery } from "@/test/render";
import {
	buildLiveChannelPlan,
	DEFAULT_LIVE_WIZARD_STATE,
	type LiveWizardState,
} from "./build-live-plan";
import { LiveLadderSection } from "./ladder-section";
import { tryImportLiveChannelIntoWizard } from "./live-plan-to-wizard";
import { liveRenditionOptionsProblem } from "./live-rendition-options";
import { LivePackagingSection } from "./packaging-section";

function Harness({ initial }: { initial: LiveWizardState }) {
	const [state, setState] = useState(initial);
	const [packaging, setPackaging] = useState(false);
	const onPatch = (patch: Partial<LiveWizardState>) =>
		setState((current) => ({ ...current, ...patch }));
	return (
		<>
			<button type="button" onClick={() => setPackaging(!packaging)}>
				Change step
			</button>
			{packaging ? (
				<LivePackagingSection
					state={state}
					credentials={[]}
					onPatch={onPatch}
				/>
			) : (
				<LiveLadderSection state={state} onPatch={onPatch} />
			)}
			<output data-testid="state">{JSON.stringify(state)}</output>
		</>
	);
}
function current(): LiveWizardState {
	return JSON.parse(screen.getByTestId("state").textContent ?? "{}");
}
function field(id: string): HTMLElement {
	const element = document.getElementById(id);
	if (!element) throw new Error(`Missing ${id}`);
	return element;
}
function fixture(): LiveWizardState {
	const state = structuredClone(DEFAULT_LIVE_WIZARD_STATE);
	state.name = "Packaging example";
	state.accountId = "33333333-3333-4333-8333-333333333333";
	state.output.credentialId = "44444444-4444-4444-8444-444444444444";
	state.output.bucket = "example-media";
	state.manifests.dash.enabled = false;
	return state;
}

describe("Live muxing settings in Packaging", () => {
	it("authors segmented TS service metadata and restores it from drafts and copied channels", () => {
		renderLocalized(<Harness initial={fixture()} />);
		fireEvent.click(screen.getByRole("button", { name: "Change step" }));
		expect(
			screen.queryByText("MPEG-TS service settings"),
		).not.toBeInTheDocument();
		fireEvent.change(field("lw-v-0-container"), { target: { value: "TS" } });
		fireEvent.change(field("lw-v-0-muxaudio"), { target: { value: "a128" } });
		const summary = screen.getByText("MPEG-TS service settings");
		expect(summary.closest("details")).not.toHaveAttribute("open");
		fireEvent.click(summary);
		for (const [label, value] of [
			["Program number", "7"],
			["PMT packet ID", "100"],
			["PCR packet ID", "256"],
			["PCR interval (ms)", "40"],
			["Packet ID for v720", "256"],
			["Packet ID for a128", "257"],
			["Minimum segment length (seconds)", "1.5"],
			["Timestamp offset (seconds)", "0"],
		] as const) {
			fireEvent.change(screen.getByLabelText(label), { target: { value } });
		}
		const state = current();
		const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
		const copied = tryImportLiveChannelIntoWizard(plan);
		if (!copied.ok) throw new Error(copied.reasonKey);
		const persisted = projectWizardDraft("live", state);
		const restored = mergeWizardDraft(fixture(), persisted, "live");
		for (const rebuilt of [restored, copied.state]) {
			expect(
				liveChannelPlanSchema.parse(buildLiveChannelPlan(rebuilt)).muxings,
			).toEqual(plan.muxings);
		}
		expect(plan.muxings[0]).toMatchObject({
			minimumSegmentLength: 1.5,
			startOffset: 0,
			configuration: {
				programNumber: 7,
				pmtPid: 100,
				pcrPid: 256,
				pcrInterval: 40,
				streamPids: { v720: 256, a128: 257 },
			},
		});
		fireEvent.change(field("lw-v-0-muxaudio"), { target: { value: "" } });
		expect(
			screen.queryByLabelText("Packet ID for a128"),
		).not.toBeInTheDocument();
		expect(
			liveChannelPlanSchema.parse(buildLiveChannelPlan(current())).muxings[0],
		).toMatchObject({
			configuration: { streamPids: { v720: 256 } },
		});
	});

	it("edits segment length, naming and output paths in the output card", () => {
		renderLocalized(<Harness initial={fixture()} />);
		fireEvent.click(screen.getByRole("button", { name: "Change step" }));
		const video = screen.getByRole("region", { name: "v720" });
		expect(field("lw-v-0-container")).toBeVisible();
		expect(field("lw-v-0-media-path")).toBeVisible();
		expect(field("lw-v-0-media-segmentNamingTemplate")).not.toBeVisible();
		fireEvent.click(within(video).getByText("Output details", { exact: true }));
		for (const id of [
			"lw-v-0-container",
			"lw-v-0-media-segmentNamingTemplate",
			"lw-v-0-media-segmentNaming",
			"lw-v-0-media-initSegmentName",
			"lw-v-0-media-path",
		]) {
			expect(field(id)).toBeVisible();
			expect(video).toContainElement(field(id));
		}
		fireEvent.change(field("lw-v-0-media-segmentNamingTemplate"), {
			target: { value: "video_{rand_chars:8}_%number%.m4s" },
		});
		expect(field("lw-v-0-media-segmentNaming")).toBeDisabled();
		fireEvent.change(field("lw-v-0-media-path"), {
			target: { value: "media/primary" },
		});
		const segmentLength = within(video).getByLabelText("Segment length (s)");
		expect(segmentLength).toBeVisible();
		fireEvent.change(segmentLength, {
			target: { value: "4" },
		});
		const plan = buildLiveChannelPlan(current());
		expect(plan.muxings.find((muxing) => muxing.key === "v720")).toMatchObject({
			destination: { path: "media/primary" },
			segmentNamingTemplate: "video_{rand_chars:8}_%number%.m4s",
			segmentLength: 4,
		});
		expect(plan.muxings.find((muxing) => muxing.key === "a128")).toMatchObject({
			segmentLength: DEFAULT_LIVE_WIZARD_STATE.segmentLength,
		});
	});

	it.each([
		"en",
		"ja",
	] as const)("sets segment lengths on independent muxings (%s)", (locale) => {
		const initial = fixture();
		initial.segmentLength = 8;
		initial.manifests.dash.enabled = true;
		const firstVideo = initial.videos[0];
		if (!firstVideo) throw new Error("Missing video fixture");
		firstVideo.container = "TS";
		initial.videos.push({
			...firstVideo,
			container: "CMAF",
			height: 1080,
			bitrate: 5_000_000,
			extras: undefined,
		});
		const restored = mergeWizardDraft(
			fixture(),
			projectWizardDraft("live", initial),
			"live",
		);
		renderLocalized(<Harness initial={restored} />, locale);
		fireEvent.click(screen.getByRole("button", { name: "Change step" }));
		const label = locale === "ja" ? "セグメント長 (秒)" : "Segment length (s)";
		const first = within(screen.getByRole("region", { name: "v720" }));
		const second = within(screen.getByRole("region", { name: "v1080" }));
		const audio = within(screen.getByRole("region", { name: "a128" }));
		const tsLength = first.getByRole("spinbutton", { name: label });
		const cmafLength = second.getByRole("spinbutton", { name: label });
		const audioLength = audio.getByRole("spinbutton", { name: label });
		expect(screen.getAllByRole("spinbutton", { name: label })).toEqual([
			tsLength,
			cmafLength,
			audioLength,
		]);
		for (const control of [tsLength, cmafLength, audioLength])
			expect(control).toHaveAttribute("placeholder", "8");
		fireEvent.change(tsLength, { target: { value: "4.25" } });
		fireEvent.change(cmafLength, { target: { value: "0.5" } });
		fireEvent.change(audioLength, { target: { value: "2" } });
		const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(current()));
		expect(
			compileLiveChannel(plan)
				.filter((op) => op.step.startsWith("muxing:"))
				.map((op) => [op.step, op.payload?.segmentLength]),
		).toEqual([
			["muxing:v720", 4.25],
			["muxing:v1080", 0.5],
			["muxing:a128", 2],
		]);
		fireEvent.change(cmafLength, { target: { value: "" } });
		expect(buildLiveChannelPlan(current()).muxings[1]).toMatchObject({
			key: "v1080",
			segmentLength: 8,
		});
	});

	it("retains the separate audio length when toggling its own container", () => {
		const initial = fixture();
		const video = initial.videos[0];
		const audio = initial.audios[0];
		if (!video || !audio) throw new Error("Missing rendition fixture");
		video.container = "TS";
		video.muxedAudioKeys = ["a128"];
		audio.ownContainer = false;
		audio.muxing = { segmentLength: 5 };
		renderLocalized(<Harness initial={initial} />);
		fireEvent.click(screen.getByRole("button", { name: "Change step" }));
		expect(document.getElementById("lw-a-0-segmentLength")).toBeNull();
		fireEvent.change(field("lw-v-0-segmentLength"), {
			target: { value: "3" },
		});
		const muxings = buildLiveChannelPlan(current()).muxings;
		expect(
			liveRenditionOptionsProblem(current(), buildLiveChannelPlan(current())),
		).toBeUndefined();
		expect(muxings).toHaveLength(1);
		expect(muxings[0]).toMatchObject({
			key: "v720",
			kind: "TS",
			segmentLength: 3,
			additionalStreamKeys: ["a128"],
		});
		fireEvent.click(field("lw-a-0-own"));
		expect(field("lw-a-0-segmentLength")).toHaveValue(5);
		expect(
			buildLiveChannelPlan(current()).muxings.map((muxing) =>
				"segmentLength" in muxing ? muxing.segmentLength : undefined,
			),
		).toEqual([3, 5]);
	});

	it("keeps per-output DRM actions connected to primary and additional manifests", () => {
		const initial = fixture();
		initial.manifests.additionalHls = [{ ...initial.manifests.hls }];
		initial.manifests.additionalDash = [{ ...initial.manifests.dash }];
		renderWithQuery(<Harness initial={initial} />);
		fireEvent.click(screen.getByRole("button", { name: "Change step" }));
		const video = screen.getByRole("region", { name: "v720" });
		const disclosure = within(video).getByText("Encryption / DRM (0)");
		fireEvent.click(disclosure);
		fireEvent.keyDown(within(video).getByText("Add encryption"), {
			key: "ArrowDown",
		});
		fireEvent.click(screen.getByRole("menuitem", { name: "CENC" }));
		expect(current().drm).toHaveLength(1);
		expect(current().drm?.[0]?.muxingKey).toBe("v720");
		const manifests = () => [
			current().manifests.hls,
			current().manifests.dash,
			...(current().manifests.additionalHls ?? []),
			...(current().manifests.additionalDash ?? []),
		];
		expect(manifests().map((manifest) => manifest.drmKind)).toEqual([
			"CENC",
			"CENC",
			"CENC",
			"CENC",
		]);
		fireEvent.click(
			within(video).getByRole("button", { name: "Remove encryption" }),
		);
		expect(current().drm).toBeUndefined();
		expect(manifests().map((manifest) => manifest.drmKind)).toEqual([
			undefined,
			undefined,
			undefined,
			undefined,
		]);
	});

	it.each([
		"en",
		"ja",
	] as const)("keeps codec/input settings on Ladder and muxing controls in Packaging in %s", async (locale) => {
		renderLocalized(<Harness initial={fixture()} />, locale);
		expect(field("lw-v-0-bitrate")).toBeInTheDocument();
		fireEvent.click(
			screen.getByText(locale === "ja" ? "詳細設定(H264)" : "Advanced (H264)", {
				exact: true,
			}),
		);
		expect(
			await screen.findByLabelText(
				locale === "ja" ? "入力トラック位置" : "Input track position",
				{ selector: "#lw-v-0-input-position" },
			),
		).toBeVisible();
		for (const id of [
			"lw-v-0-container",
			"lw-a-0-container",
			"lw-a-0-own",
			"lw-v-0-media-path",
			"lw-v-0-segmentLength",
		])
			expect(document.getElementById(id)).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Change step" }));
		for (const id of [
			"lw-v-0-container",
			"lw-a-0-container",
			"lw-a-0-own",
			"lw-v-0-media-path",
			"lw-v-0-segmentLength",
		])
			expect(field(id)).toBeInTheDocument();
		expect(document.getElementById("lw-v-0-bitrate")).toBeNull();
		expect(document.getElementById("lw-v-0-input-position")).toBeNull();
	});

	it("preserves imported and restored muxing options across step navigation", () => {
		const state = fixture();
		state.segmentLength = 4;
		const video = state.videos[0];
		if (!video) throw new Error("Missing video fixture");
		video.container = "CMAF";
		video.cmaf = {
			framesPerCmafChunk: 8,
			initSegmentNameTemplate: "init_{rand_chars:8}.mp4",
		};
		video.muxing = {
			path: "media/video",
			segmentNamingTemplate: "v_{rand_chars:8}_%number%.m4s",
			segmentLength: 0.5,
		};
		const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
		const imported = tryImportLiveChannelIntoWizard(plan);
		if (!imported.ok) throw new Error(imported.reasonKey);
		const restored = mergeWizardDraft(
			DEFAULT_LIVE_WIZARD_STATE,
			projectWizardDraft("live", imported.state),
			"live",
		);
		renderLocalized(<Harness initial={restored} />);
		fireEvent.click(screen.getByRole("button", { name: "Change step" }));
		expect(field("lw-v-0-container")).toHaveValue("CMAF");
		expect(field("lw-v-0-cmaf-framesPerCmafChunk")).toHaveValue(8);
		expect(field("lw-v-0-media-segmentNamingTemplate")).toHaveValue(
			video.muxing.segmentNamingTemplate,
		);
		expect(field("lw-v-0-segmentLength")).toHaveValue(0.5);
		expect(field("lw-a-0-segmentLength")).toHaveValue(4);
		fireEvent.click(screen.getByRole("button", { name: "Change step" }));
		fireEvent.click(screen.getByRole("button", { name: "Change step" }));
		expect(field("lw-v-0-segmentLength")).toHaveValue(0.5);
		expect(field("lw-a-0-segmentLength")).toHaveValue(4);
		expect(
			liveChannelPlanSchema.parse(buildLiveChannelPlan(current())),
		).toEqual(plan);
	});

	it("keeps bundled audio identity when Packaging and Ladder are edited in turn", () => {
		renderLocalized(<Harness initial={fixture()} />);
		fireEvent.click(screen.getByRole("button", { name: "Change step" }));
		fireEvent.change(field("lw-v-0-container"), { target: { value: "TS" } });
		fireEvent.change(field("lw-v-0-muxaudio"), { target: { value: "a128" } });
		expect(field("lw-a-0-own")).not.toBeChecked();
		fireEvent.change(field("lw-v-0-media-path"), {
			target: { value: "media/bundled" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Change step" }));
		fireEvent.change(field("lw-a-0-bitrate"), { target: { value: "192000" } });
		fireEvent.click(screen.getByRole("button", { name: "Change step" }));
		expect(field("lw-v-0-muxaudio")).toHaveValue("a128");
		expect(field("lw-v-0-media-path")).toHaveValue("media/bundled");
		const plan = buildLiveChannelPlan(current());
		const muxing = plan.muxings.find((muxing) => muxing.kind === "TS");
		expect(muxing?.additionalStreamKeys).toEqual(["a128"]);
		expect(
			plan.muxings.filter((muxing) => muxing.streamKey === "a128"),
		).toEqual([]);
	});
});

it("restores Live fMP4 compatibility options through a draft and a channel copy", () => {
	renderLocalized(<Harness initial={fixture()} />);
	fireEvent.click(screen.getByRole("button", { name: "Change step" }));
	const video = screen.getByRole("region", { name: "v720" });
	fireEvent.click(within(video).getByText("Output details", { exact: true }));
	for (const [name, value] of [
		["minimumSegmentLength", "1"],
		["initSegmentNameTemplate", "init_{rand_chars:8}.mp4"],
		["ptsAlignMode", "ALIGN_ZERO_NEGATIVE_CTO"],
		["writeDurationPerSample", "false"],
	] as const) {
		fireEvent.change(field(`lw-v-0-media-${name}`), { target: { value } });
	}
	expect(document.getElementById("lw-v-0-media-initSegmentName")).toBeNull();
	const state = current();
	const expected = {
		minimumSegmentLength: 1,
		initSegmentNameTemplate: "init_{rand_chars:8}.mp4",
		ptsAlignMode: "ALIGN_ZERO_NEGATIVE_CTO",
		writeDurationPerSample: false,
	};
	const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
	const copied = tryImportLiveChannelIntoWizard(plan);
	if (!copied.ok) throw new Error(copied.reasonKey);
	const restored = mergeWizardDraft(
		fixture(),
		projectWizardDraft("live", state),
		"live",
	);
	for (const settings of [state, restored, copied.state])
		expect(
			liveChannelPlanSchema.parse(buildLiveChannelPlan(settings)).muxings[0],
		).toMatchObject(expected);
});
