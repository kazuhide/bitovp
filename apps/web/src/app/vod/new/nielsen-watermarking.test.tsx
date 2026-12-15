import { normalizeVodInputTimelineDocument } from "@bitovp/core/vod-input-timeline";
import { fireEvent, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
	buildLiveChannelPlan,
	DEFAULT_LIVE_WIZARD_STATE,
} from "@/app/live/new/build-live-plan";
import {
	readWizardDraft,
	restoreLiveWizardDraft,
	restoreVodWizardDraft,
	writeWizardDraft,
} from "@/lib/wizard-draft";
import { renderLocalized, renderWithQuery } from "@/test/render";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardState,
} from "./build-plan";
import { timeline } from "./input-timeline/test-fixtures";
import { NielsenWatermarking } from "./nielsen-watermarking";
import { EncodingOptionsSection } from "./wizard-sections";

afterEach(() => localStorage.clear());

const nielsen = {
	pcmToId3TaggingEnabled: true,
	distributorId: "station.example",
} as const;

it("keeps VOD tagging off until explicitly selected and removes it when unchecked", () => {
	let current: WizardState = structuredClone(DEFAULT_WIZARD_STATE);
	function Harness() {
		const [state, setState] = useState(current);
		current = state;
		return (
			<EncodingOptionsSection
				state={state}
				onPatch={(patch) => setState((s) => ({ ...s, ...patch }))}
			/>
		);
	}
	renderWithQuery(<Harness />);
	fireEvent.click(
		screen.getByText("Nielsen PCM to ID3", { selector: "summary" }),
	);
	const checkbox = screen.getByLabelText(
		"Convert Nielsen audio watermarks to ID3 tags",
	);
	expect(checkbox).not.toBeChecked();
	expect(buildPlan(current)).not.toHaveProperty("nielsen");
	fireEvent.click(checkbox);
	const id = screen.getByLabelText("Nielsen distributor ID");
	expect(id).toHaveAttribute("maxlength", "48");
	expect(screen.getByText("Enter your Nielsen distributor ID.")).toBeVisible();
	fireEvent.change(id, { target: { value: nielsen.distributorId } });
	expect(buildPlan(current).nielsen).toEqual(nielsen);
	fireEvent.click(checkbox);
	expect(buildPlan(current)).not.toHaveProperty("nielsen");
});

it("keeps Live tagging unavailable until audio exists, and lets the user clear an existing choice", () => {
	const onChange = vi.fn();
	const { rerender } = renderLocalized(
		<NielsenWatermarking
			live
			value={undefined}
			hasAudio={false}
			onChange={onChange}
		/>,
		"ja",
	);
	fireEvent.click(
		screen.getByText("Nielsen PCM から ID3 への変換", { selector: "summary" }),
	);
	const toggle = screen.getByLabelText(
		"Nielsen の音声ウォーターマークを ID3 タグに変換する",
	);
	expect(toggle).toBeDisabled();
	expect(
		screen.getByText("Nielsen タグを使用するには音声のエンコードが必要です。"),
	).toBeVisible();
	rerender(
		<NielsenWatermarking
			live
			value={nielsen}
			hasAudio={false}
			onChange={onChange}
		/>,
	);
	expect(toggle).toBeEnabled();
	expect(screen.getByLabelText("Nielsen 配信事業者 ID")).toHaveValue(
		nielsen.distributorId,
	);
	fireEvent.click(toggle);
	expect(onChange).toHaveBeenCalledWith(undefined);
});

it("retains Nielsen on the separate packed audio file plan", () => {
	const state: WizardState = {
		...DEFAULT_WIZARD_STATE,
		audioFile: {
			mode: "PACKED_AUDIO",
			position: 0,
			bitrate: 128000,
			rate: 48000,
			segmentLength: 4,
		},
		nielsen,
	};
	expect(buildPlan(state).nielsen).toEqual(nielsen);
});

it("persists and clears the distributor ID in Live and VOD drafts", () => {
	const vod = { ...DEFAULT_WIZARD_STATE, nielsen };
	const live = { ...DEFAULT_LIVE_WIZARD_STATE, nielsen };
	writeWizardDraft("vod", "vod", vod, 2);
	writeWizardDraft("live", "live", live, 2);
	const vodDraft = readWizardDraft("vod", "vod");
	const liveDraft = readWizardDraft("live", "live");
	if (!vodDraft || !liveDraft) throw new Error("Missing Nielsen drafts");
	expect(
		buildPlan(restoreVodWizardDraft(DEFAULT_WIZARD_STATE, vodDraft)).nielsen,
	).toEqual(nielsen);
	expect(
		buildLiveChannelPlan(
			restoreLiveWizardDraft(DEFAULT_LIVE_WIZARD_STATE, liveDraft),
		).nielsen,
	).toEqual(nielsen);
	writeWizardDraft("vod", "vod", DEFAULT_WIZARD_STATE, 2);
	writeWizardDraft("live", "live", DEFAULT_LIVE_WIZARD_STATE, 2);
	const vodCleared = readWizardDraft("vod", "vod");
	const liveCleared = readWizardDraft("live", "live");
	if (!vodCleared || !liveCleared) throw new Error("Missing cleared drafts");
	expect(restoreVodWizardDraft(vod, vodCleared).nielsen).toBeUndefined();
	expect(restoreLiveWizardDraft(live, liveCleared).nielsen).toBeUndefined();
});

it.each([
	[false, "muted"],
	[true, "empty"],
] as const)("does not offer Nielsen in file view %s with a %s timeline audio track", (fileView, condition) => {
	const doc = normalizeVodInputTimelineDocument(timeline());
	const state = {
		...DEFAULT_WIZARD_STATE,
		inputTimeline: {
			...doc,
			...(condition === "muted" ? { audioEnabled: false } : { audioClips: [] }),
		},
	};
	expect(state.audios.length).toBeGreaterThan(0);
	renderWithQuery(
		<EncodingOptionsSection
			state={state}
			fileView={fileView}
			onPatch={vi.fn()}
		/>,
	);
	fireEvent.click(
		screen.getByText("Nielsen PCM to ID3", { selector: "summary" }),
	);
	expect(
		screen.getByLabelText("Convert Nielsen audio watermarks to ID3 tags"),
	).toBeDisabled();
});
