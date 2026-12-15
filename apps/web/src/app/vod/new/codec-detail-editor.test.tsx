import { encodingPlanSchema } from "@bitovp/core";
import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
import { H264AdvancedEditor, H265V2AdvancedEditor } from "./rendition-editors";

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
	expect(screen.getByLabelText(earlySkip)).toBeVisible();
	const delimiter = screen.getByLabelText(
		locale === "ja"
			? "アクセスユニット区切り（AUD）"
			: "Access unit delimiter (AUD)",
	);
	const pyramid = screen.getByLabelText(
		locale === "ja" ? "B ピラミッド" : "B-frame pyramid",
	);
	fireEvent.change(delimiter, { target: { value: "true" } });
	expect(onChange).toHaveBeenLastCalledWith(
		expect.objectContaining({ accessUnitDelimiter: true }),
	);
	fireEvent.change(pyramid, { target: { value: "false" } });
	expect(onChange).toHaveBeenLastCalledWith(
		expect.objectContaining({ bPyramid: false }),
	);
});

it("groups the existing and additional H.264 controls under the same headings", async () => {
	const user = userEvent.setup();
	render(
		<H264AdvancedEditor idBase="video" value={{}} onChange={vi.fn()} />,
		"ja",
	);
	const opener = screen.getByText("詳細設定(H264)", { selector: "summary" });
	const advanced = opener.closest("details");
	if (!advanced) throw new Error("Missing H.264 settings");
	expect(advanced.querySelector("input, select")).toBeNull();
	await user.click(opener);
	const settings = within(advanced);
	for (const [heading, ids] of [
		["基本設定", ["presetConfiguration", "profile", "level", "rate"]],
		["レート制御", ["crf", "minBitrate", "maxBitrate", "bufsize", "qpMax"]],
		["GOP とキーフレーム", ["minGop", "maxGop", "openGop"]],
		["画素とアスペクト比", ["sampleAspectRatioNumerator", "pixelFormat"]],
	] as const) {
		const group = settings
			.getByRole("heading", { name: heading })
			.closest("section");
		for (const id of ids)
			expect(group?.querySelector(`#video-${id}`)).toBeVisible();
	}
	const slices = settings.getByLabelText("スライス数");
	expect(slices).toHaveAttribute("min", "1");
	expect(slices).toHaveAttribute("max", "135");
	expect(slices).toHaveAttribute("step", "1");
	expect(slices).toHaveAttribute("placeholder", "1–135");
	expect(settings.queryByRole("option", { name: "VOD_HIGH_SPEED" })).toBeNull();
	const controls = Array.from(advanced.querySelectorAll("input, select"));
	expect(controls.every((control) => control.closest("section") !== null)).toBe(
		true,
	);
	expect(new Set(controls.map(({ id }) => id)).size).toBe(controls.length);
	const pixels = settings
		.getByRole("heading", { name: "画素とアスペクト比" })
		.closest("section");
	if (!pixels) throw new Error("Missing aspect-ratio settings");
	expect(within(pixels).getByLabelText("表示アスペクト比の分子")).toBeVisible();
	expect(settings.queryByRole("searchbox")).not.toBeInTheDocument();
	expect(advanced.querySelector("details")).toBeNull();
});

it("shows the selected H.264 preset default without writing field overrides", async () => {
	const user = userEvent.setup();
	const onChange = vi.fn();
	const { rerender } = render(
		<H264AdvancedEditor idBase="video" value={{}} onChange={onChange} />,
	);
	await user.click(
		screen.getByText("Advanced (H264)", { selector: "summary" }),
	);
	const frames = screen.getByLabelText("B-frames");
	expect(frames).toHaveValue(null);
	expect(frames).toHaveAttribute("placeholder", "8");
	await user.click(
		screen.getByRole("button", {
			name: "B-frames — more information",
		}),
	);
	const help = screen.getByRole("note");
	expect(help).toHaveTextContent("API parameter bframes");
	expect(
		within(help).getByRole("link", { name: "Bitmovin preset table" }),
	).toHaveAttribute(
		"href",
		"https://developer.bitmovin.com/encoding/docs/h264-presets",
	);
	await user.click(within(help).getByRole("button", { name: "Close" }));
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

it("shows HEVCv2 picture and color settings directly while preserving codec limits", async () => {
	const user = userEvent.setup();
	render(
		<H265V2AdvancedEditor
			idBase="video"
			value={{}}
			qualityControlsAvailable={false}
			onChange={vi.fn()}
		/>,
	);
	const opener = screen.getByText("Advanced HEVCv2", { selector: "summary" });
	await user.click(opener);
	const advanced = opener.closest("details");
	if (!advanced) throw new Error("Missing HEVCv2 settings");
	const settings = within(advanced);
	expect(
		settings.getByLabelText("Display aspect ratio numerator"),
	).toBeVisible();
	expect(settings.getByLabelText("Color space")).toBeVisible();
	expect(settings.queryByLabelText("Maximum merge candidates")).toBeNull();
	expect(settings.queryByLabelText("Access unit delimiter (AUD)")).toBeNull();
	expect(settings.queryByLabelText("B-frame pyramid")).toBeNull();
	expect(advanced.querySelector("details")).toBeNull();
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

it("keeps codec-specific B-frame controls and obsolete presets in saved drafts for correction", () => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.videos = [
		{
			codec: "H264",
			height: 720,
			bitrate: 1000000,
			h264: {
				bPyramid: "NORMAL",
				slices: 135,
				presetConfiguration: "VOD_HIGH_SPEED",
			},
		},
		{
			codec: "H265",
			height: 360,
			bitrate: 600000,
			h265: { bPyramid: false, accessUnitDelimiter: true },
		},
	];
	writeWizardDraft("video-settings", "vod", state, 2);
	const draft = readWizardDraft("video-settings", "vod");
	if (!draft) throw new Error("Missing saved video settings");
	const restored = mergeWizardDraft(
		structuredClone(DEFAULT_WIZARD_STATE),
		draft.value,
		"vod",
	);
	expect(restored.videos).toEqual(state.videos);
	expect(encodingPlanSchema.safeParse(buildPlan(restored)).success).toBe(false);
	render(
		<H264AdvancedEditor
			idBase="saved-video"
			inline
			value={restored.videos[0]?.h264}
			onChange={vi.fn()}
		/>,
	);
	expect(screen.getByLabelText("Preset configuration")).toHaveValue(
		"VOD_HIGH_SPEED",
	);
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
