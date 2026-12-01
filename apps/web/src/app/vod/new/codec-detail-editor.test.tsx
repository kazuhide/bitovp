import { encodingPlanSchema } from "@bitovp/core";
import { fireEvent, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
	mergeWizardDraft,
	readWizardDraft,
	writeWizardDraft,
} from "@/lib/wizard-draft";
import { renderLocalized as render } from "@/test/render";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardH264Options,
	type WizardH265Options,
} from "./build-plan";
import { AudioCutoffEditor, CodecDetailEditor } from "./codec-detail-editor";
import { CODEC_DETAIL_FIELDS } from "./codec-detail-fields";
import {
	CODEC_DETAIL_LABELS,
	CODEC_FIELD_GROUPS,
} from "./codec-detail-presentation";
import { H264AdvancedEditor } from "./rendition-editors";

afterEach(() => localStorage.clear());

it("locates each detailed API field in a single localized group", () => {
	const keys = CODEC_FIELD_GROUPS.flatMap((group) => [...group.fields]);
	expect(new Set(keys).size).toBe(keys.length);
	for (const { key } of Object.values(CODEC_DETAIL_FIELDS).flat()) {
		expect(keys).toContain(key);
		expect(CODEC_DETAIL_LABELS[key]?.[1]).toBeTruthy();
	}
});

it.each([
	"en",
	"ja",
] as const)("edits and clears detailed H265 settings in %s", (locale) => {
	const onChange = vi.fn();
	render(
		<CodecDetailEditor
			idBase="details"
			codec="H265"
			value={{ maxMerge: 3, earlySkip: false } satisfies WizardH265Options}
			onChange={onChange}
		/>,
		locale,
	);
	const label =
		locale === "ja" ? "最大マージ候補数" : "Maximum merge candidates";
	const earlySkip = locale === "ja" ? "早期スキップ" : "Early skip";
	fireEvent.change(screen.getByLabelText(label), {
		target: { value: "5" },
	});
	expect(onChange).toHaveBeenLastCalledWith({ maxMerge: 5, earlySkip: false });
	fireEvent.change(screen.getByLabelText(label), {
		target: { value: "" },
	});
	expect(onChange).toHaveBeenLastCalledWith({
		maxMerge: undefined,
		earlySkip: false,
	});
	fireEvent.change(
		screen.getByLabelText(
			locale === "ja" ? "コーデック設定を検索" : "Find a codec setting",
		),
		{ target: { value: "maxMerge" } },
	);
	expect(screen.queryByLabelText(earlySkip)).not.toBeInTheDocument();
	expect(screen.getByLabelText(label)).toBeInTheDocument();
});

it("finds a localized setting and organizes aspect ratio separately from rate", () => {
	render(
		<H264AdvancedEditor idBase="video" value={{}} onChange={vi.fn()} />,
		"ja",
	);
	const pixels = screen.getByText("画素とアスペクト比").closest("details");
	expect(pixels).not.toBeNull();
	expect(
		within(pixels as HTMLElement).getByLabelText("サンプルアスペクト比の分子"),
	).toBeInTheDocument();
	const search = screen.getByLabelText("コーデック設定を検索");
	fireEvent.change(search, { target: { value: "マージ" } });
	expect(screen.queryByText("画素とアスペクト比")).not.toBeInTheDocument();
	fireEvent.change(search, { target: { value: "適応量子化" } });
	expect(screen.getByText("量子化と視覚特性")).toBeInTheDocument();
	expect(screen.queryByText("レート制御")).not.toBeInTheDocument();
});

it("shows the selected H.264 preset default without writing field overrides", () => {
	const onChange = vi.fn();
	const { rerender } = render(
		<H264AdvancedEditor idBase="video" value={{}} onChange={onChange} />,
	);
	const frames = screen.getByLabelText("B-frames");
	expect(frames).toHaveValue(null);
	expect(frames).toHaveAttribute("placeholder", "8");
	expect(onChange).not.toHaveBeenCalled();
	rerender(
		<H264AdvancedEditor
			idBase="video"
			value={{ presetConfiguration: "VOD_STANDARD", bframes: 0 }}
			onChange={onChange}
		/>,
	);
	expect(frames).toHaveAttribute("placeholder", "3");
	expect(frames).toHaveValue(0);
	fireEvent.change(frames, { target: { value: "" } });
	expect(onChange).toHaveBeenLastCalledWith({
		presetConfiguration: "VOD_STANDARD",
		bframes: undefined,
	});
});

it("sets a complete caption configuration and can remove it", () => {
	const onChange = vi.fn();
	render(
		<CodecDetailEditor
			idBase="captions"
			codec="H264"
			value={{} as WizardH264Options}
			onChange={onChange}
		/>,
	);
	fireEvent.change(
		screen.getByLabelText("Pass through CEA-608 / 708 captions"),
		{
			target: { value: "true" },
		},
	);
	expect(onChange).toHaveBeenLastCalledWith({
		cea608708SubtitleConfig: {
			passthroughActivated: true,
			passthroughMode: "VIDEO_STREAM",
		},
	});
	fireEvent.change(
		screen.getByLabelText("Pass through CEA-608 / 708 captions"),
		{
			target: { value: "" },
		},
	);
	expect(onChange).toHaveBeenLastCalledWith({
		cea608708SubtitleConfig: undefined,
	});
});

it.each([
	"en",
	"ja",
] as const)("keeps Hz explicit and makes cutoff optional in %s", (locale) => {
	const onChange = vi.fn();
	render(
		<AudioCutoffEditor id="cutoff" value={16000} onChange={onChange} />,
		locale,
	);
	const input = screen.getByLabelText(
		locale === "ja" ? "カットオフ周波数 (Hz)" : "Cutoff frequency (Hz)",
	);
	fireEvent.change(input, { target: { value: "12000" } });
	expect(onChange).toHaveBeenLastCalledWith(12000);
	fireEvent.change(input, { target: { value: "" } });
	expect(onChange).toHaveBeenLastCalledWith(undefined);
});

it("keeps detailed values and invalid values in the saved draft for correction", () => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.videos = [
		{
			codec: "H264",
			height: 720,
			bitrate: 1000000,
			h264: {
				deblockAlpha: -2,
				mixedReferences: false,
				partitions: ["P8X8", "I4X4"],
				cea608708SubtitleConfig: {
					passthroughActivated: false,
					passthroughMode: "CAPTION_STREAM",
				},
			},
		},
	];
	state.audios = [
		{ codec: "AC3", bitrate: 128000, rate: 48000, cutoffFrequency: -1 },
	];
	writeWizardDraft("details", "vod", state, 2);
	const draft = readWizardDraft("details", "vod");
	if (!draft) throw new Error("Missing saved details");
	const restored = mergeWizardDraft(
		structuredClone(DEFAULT_WIZARD_STATE),
		draft.value,
		"vod",
	);
	expect(restored.videos).toEqual(state.videos);
	expect(restored.audios).toEqual(state.audios);
	expect(encodingPlanSchema.safeParse(buildPlan(restored)).success).toBe(false);
});

it("renders incomplete nested controls safely after restoring a malformed draft", () => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.videos = [
		{
			codec: "H264",
			height: 720,
			bitrate: 1000000,
			h264: {
				deblockAlpha: 0,
				cea608708SubtitleConfig: {},
				displayAspectRatio: { numerator: 16 },
				partitions: ["ALL"],
			} as unknown as WizardH264Options,
		},
	];
	writeWizardDraft("incomplete-details", "vod", state, 2);
	const draft = readWizardDraft("incomplete-details", "vod");
	if (!draft) throw new Error("Missing malformed draft");
	const restored = mergeWizardDraft(
		structuredClone(DEFAULT_WIZARD_STATE),
		draft.value,
		"vod",
	);
	expect(restored.videos[0]?.h264?.deblockAlpha).toBe(0);
	expect(() =>
		render(
			<CodecDetailEditor
				idBase="incomplete"
				codec="H264"
				value={restored.videos[0]?.h264 ?? {}}
				onChange={vi.fn()}
			/>,
		),
	).not.toThrow();
	expect(
		screen.getByLabelText("Pass through CEA-608 / 708 captions"),
	).toHaveValue("");
	expect(encodingPlanSchema.safeParse(buildPlan(restored)).success).toBe(false);
});
