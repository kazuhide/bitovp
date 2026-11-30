"use client";

import {
	AUDIO_VOLUME_FORMATS,
	SCALING_ALGORITHMS,
	TEXT_FILTER_FONTS,
} from "@bitovp/core";
import { Field } from "@/components/ui/field";
import { Input, SelectNative, Textarea } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import { AudioMixFilterEditor } from "./audio-mix-filter-editor";
import {
	isWizardWatermarkFilter,
	type WizardFilter,
	type WizardInputFile,
	wizardInputStorage,
	wizardWatermarkFile,
} from "./build-plan";
import {
	TextFilterFields,
	type TextFilterSourceRate,
} from "./text-filter-fields";
import { Collapsible } from "./wizard-fields";

export const FILTER_KINDS = [
	"DEINTERLACE",
	"SCALE",
	"CROP",
	"ROTATE",
	"WATERMARK",
	"ENHANCED_WATERMARK",
	"DOLBY_LOUDNESS",
	"AUDIO_MIX",
	"TEXT",
	"AUDIO_VOLUME",
	"EBU_R128_SINGLE_PASS",
	"ENHANCED_DEINTERLACE",
	"CONFORM",
	"INTERLACE",
	"DENOISE_HQDN3D",
	"UNSHARP",
] as const;
export function newFilter(
	key: string,
	kind: (typeof FILTER_KINDS)[number],
	inputKey = "",
): WizardFilter {
	switch (kind) {
		case "DEINTERLACE":
			return { key };
		case "CROP":
			return { key, kind, left: 0, top: 0 };
		case "ROTATE":
			return { key, kind, rotation: 90 };
		case "ENHANCED_WATERMARK":
		case "WATERMARK":
			return { key, kind, inputKey, imagePath: "", left: 0, top: 0 };
		case "TEXT":
			return {
				key,
				kind,
				text: "Text",
				x: "10",
				y: "10",
				font: "DEJAVUSANS",
				fontSize: 24,
			};
		case "AUDIO_MIX":
			return {
				key,
				kind,
				channelLayout: "STEREO",
				audioMixChannels: [
					{
						channelNumber: 0,
						sourceChannels: [{ type: "CHANNEL_NUMBER", channelNumber: 0 }],
					},
					{
						channelNumber: 1,
						sourceChannels: [{ type: "CHANNEL_NUMBER", channelNumber: 1 }],
					},
				],
			};
		case "AUDIO_VOLUME":
			return { key, kind, volume: 100, unit: "PERCENT" };
		case "CONFORM":
			return { key, kind, targetFps: 25 };
		case "INTERLACE":
		case "ENHANCED_DEINTERLACE":
		case "DENOISE_HQDN3D":
		case "SCALE":
		case "DOLBY_LOUDNESS":
		case "UNSHARP":
		case "EBU_R128_SINGLE_PASS":
			return { key, kind };
	}
}
type Control = "number" | "text" | readonly string[];
type Spec = [string, string, string, Control];
const edges: Spec[] = [
	["left", "Left", "左", "number"],
	["right", "Right", "右", "number"],
	["top", "Top", "上", "number"],
	["bottom", "Bottom", "下", "number"],
	["unit", "Unit", "単位", ["PIXELS", "PERCENTS"]],
];
const fields: Partial<Record<(typeof FILTER_KINDS)[number], Spec[]>> = {
	SCALE: [
		["width", "Filter width (px)", "フィルターの幅 (px)", "number"],
		["height", "Filter height (px)", "フィルターの高さ (px)", "number"],
		[
			"scalingAlgorithm",
			"Scaling algorithm",
			"スケーリングアルゴリズム",
			SCALING_ALGORITHMS,
		],
		[
			"sampleAspectRatioNumerator",
			"Pixel aspect ratio numerator",
			"画素の縦横比（分子）",
			"number",
		],
		[
			"sampleAspectRatioDenominator",
			"Pixel aspect ratio denominator",
			"画素の縦横比（分母）",
			"number",
		],
	],
	ENHANCED_DEINTERLACE: [
		["mode", "Output frames", "出力フレーム", ["FRAME", "FIELD"]],
		[
			"parity",
			"Field order",
			"フィールド順",
			["TOP_FIELD_FIRST", "BOTTOM_FIELD_FIRST"],
		],
		[
			"autoEnable",
			"Apply filter",
			"フィルターの適用条件",
			["ALWAYS_ON", "META_DATA_BASED"],
		],
	],
	CONFORM: [
		[
			"targetFps",
			"Target frame rate (fps)",
			"変換後のフレームレート（fps）",
			"number",
		],
	],
	INTERLACE: [
		[
			"mode",
			"Interlace mode",
			"インターレースモード",
			[
				"TOP",
				"BOTTOM",
				"DROP_EVEN",
				"DROP_ODD",
				"PAD",
				"INTERLACE_X2",
				"MERGE",
				"MERGE_X2",
			],
		],
		[
			"verticalLowPassFilteringMode",
			"Vertical low-pass filter",
			"垂直ローパスフィルター",
			["DISABLED", "LOW_PASS", "COMPLEX"],
		],
	],
	DENOISE_HQDN3D: [
		["lumaSpatial", "Spatial luma", "輝度（空間方向）", "number"],
		["chromaSpatial", "Spatial chroma", "色差（空間方向）", "number"],
		["lumaTmp", "Temporal luma", "輝度（時間方向）", "number"],
		["chromaTmp", "Temporal chroma", "色差（時間方向）", "number"],
	],
	UNSHARP: [
		[
			"lumaMatrixHorizontalSize",
			"Luma matrix width",
			"輝度マトリクス幅",
			"number",
		],
		[
			"lumaMatrixVerticalSize",
			"Luma matrix height",
			"輝度マトリクス高さ",
			"number",
		],
		["lumaEffectStrength", "Luma strength", "輝度の処理強度", "number"],
		[
			"chromaMatrixHorizontalSize",
			"Chroma matrix width",
			"色差マトリクス幅",
			"number",
		],
		[
			"chromaMatrixVerticalSize",
			"Chroma matrix height",
			"色差マトリクス高さ",
			"number",
		],
		["chromaEffectStrength", "Chroma strength", "色差の処理強度", "number"],
	],
	CROP: edges,
	ROTATE: [["rotation", "Rotation (degrees)", "回転角度", "number"]],
	WATERMARK: [
		["imagePath", "Image object path", "画像ファイルのパス", "text"],
		...edges,
	],
	ENHANCED_WATERMARK: [
		["imagePath", "Image object path", "画像ファイルのパス", "text"],
		...edges,
		["width", "Watermark width", "透かし画像の幅", "number"],
		["height", "Watermark height", "透かし画像の高さ", "number"],
		["opacity", "Opacity (0–1)", "不透明度（0〜1）", "number"],
	],
	DOLBY_LOUDNESS: [
		[
			"targetLoudness",
			"Target loudness (LKFS)",
			"目標ラウドネス（LKFS）",
			"number",
		],
		[
			"maximumTruePeakLevel",
			"Maximum true peak (dBTP)",
			"最大トゥルーピーク（dBTP）",
			"number",
		],
		[
			"dialogueIntelligence",
			"Dialogue Intelligence",
			"台詞の自動判定",
			["ENABLED", "DISABLED"],
		],
		[
			"speechDetectionThreshold",
			"Speech detection threshold (%)",
			"音声検出のしきい値（%）",
			"number",
		],
		[
			"contentForm",
			"Content length",
			"番組の長さ",
			["AUTO_DETECT", "LONG", "SHORT"],
		],
	],
	AUDIO_VOLUME: [
		["volume", "Volume", "音量", "number"],
		["unit", "Unit", "単位", ["PERCENT", "DB"]],
		["format", "Sample format", "サンプル形式", AUDIO_VOLUME_FORMATS],
	],
	EBU_R128_SINGLE_PASS: [
		[
			"integratedLoudness",
			"Integrated loudness (LUFS)",
			"統合ラウドネス (LUFS)",
			"number",
		],
		["loudnessRange", "Loudness range (LU)", "ラウドネス範囲 (LU)", "number"],
		[
			"maximumTruePeakLevel",
			"True peak (dBTP)",
			"最大トゥルーピーク (dBTP)",
			"number",
		],
	],
	TEXT: [
		["font", "Font", "フォント", TEXT_FILTER_FONTS],
		["x", "X position / expression", "X 座標／式", "text"],
		["y", "Y position / expression", "Y 座標／式", "text"],
		["fontColor", "Font color", "文字色", "text"],
		["alpha", "Opacity (0–1)", "不透明度 (0–1)", "number"],
		["box", "Background box", "背景ボックス", ["true", "false"]],
		["boxColor", "Box color", "背景色", "text"],
		["boxBorderWidth", "Box border width", "背景の縁幅", "number"],
		["borderWidth", "Text border width", "文字の縁幅", "number"],
		["lineSpacing", "Line spacing", "行間", "number"],
		["fixBounds", "Keep within frame", "フレーム内に補正", ["true", "false"]],
		["shadowColor", "Shadow color", "影の色", "text"],
		["shadowX", "Shadow X", "影の横位置", "number"],
		["shadowY", "Shadow Y", "影の縦位置", "number"],
	],
};

export function MediaFilterEditor({
	idBase,
	filter,
	inputFiles,
	onChange,
	sourceFrameRate,
}: {
	idBase: string;
	filter: WizardFilter;
	inputFiles: WizardInputFile[];
	sourceFrameRate?: TextFilterSourceRate;
	onChange: (next: WizardFilter, storageSelected?: boolean) => void;
}) {
	const { locale, t } = useT();
	const ja = locale === "ja";
	const selected = isWizardWatermarkFilter(filter)
		? wizardWatermarkFile(inputFiles, filter)
		: undefined;
	const inputs = inputFiles.filter((f, i, all) => {
		if (!["S3", "GENERIC_S3", "GCS"].includes(f.kind)) return false;
		const same = (other: WizardInputFile) =>
			other.inputKey === f.inputKey &&
			wizardInputStorage(other) === wizardInputStorage(f);
		return selected && same(selected)
			? selected.key === f.key
			: all.findIndex(same) === i;
	});
	const patch = (key: string, value: unknown) =>
		onChange({ ...filter, [key]: value } as WizardFilter);
	return (
		<div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
			<Field
				label={ja ? "フィルターの種類" : "Filter type"}
				htmlFor={`${idBase}-kind`}
			>
				<SelectNative
					id={`${idBase}-kind`}
					value={filter.kind ?? "DEINTERLACE"}
					onChange={(e) => {
						onChange({
							...newFilter(
								filter.key,
								e.target.value as (typeof FILTER_KINDS)[number],
								inputs[0]?.key,
							),
							...(filter.name !== undefined ? { name: filter.name } : {}),
							...(filter.description !== undefined
								? { description: filter.description }
								: {}),
						});
					}}
				>
					{FILTER_KINDS.map((k) => (
						<option key={k} value={k}>
							{k}
						</option>
					))}
				</SelectNative>
			</Field>
			{isWizardWatermarkFilter(filter) ? (
				<Field
					label={ja ? "画像の入力ストレージ" : "Image input storage"}
					htmlFor={`${idBase}-input`}
					help={
						ja
							? "S3・S3 互換・GCS HMAC の入力に対応"
							: "S3, S3-compatible and GCS HMAC inputs"
					}
				>
					<SelectNative
						id={`${idBase}-input`}
						value={selected?.key ?? filter.inputKey}
						onChange={(e) =>
							onChange({ ...filter, inputKey: e.target.value }, true)
						}
					>
						<option value="">{ja ? "入力を選択" : "Select input"}</option>
						{inputs.map((f) => (
							<option key={f.key} value={f.key}>
								{f.name ?? f.inputKey} · {f.bucket}
							</option>
						))}
						{filter.inputKey && !selected ? (
							<option value={filter.inputKey}>
								{filter.inputKey} ({ja ? "未設定" : "missing"})
							</option>
						) : null}
					</SelectNative>
				</Field>
			) : null}
			{filter.kind === "AUDIO_MIX" && (
				<AudioMixFilterEditor id={idBase} filter={filter} onChange={onChange} />
			)}
			{filter.kind === "TEXT" && (
				<TextFilterFields
					idBase={idBase}
					filter={filter}
					onChange={onChange}
					sourceFrameRate={sourceFrameRate}
				/>
			)}
			{(fields[filter.kind ?? "DEINTERLACE"] ?? []).map(
				([key, en, jp, control]) => {
					const value =
						key === "imagePath" && selected?.purpose === "FILTER_IMAGE"
							? selected.path
							: (filter as unknown as Record<string, unknown>)[key];
					const id = `${idBase}-${key}`;
					return (
						<Field
							key={key}
							htmlFor={id}
							label={ja ? jp : en}
							tooltip={
								filter.kind === "SCALE"
									? t(
											key === "width" || key === "height"
												? "wizard.scaleFilterDimensionsHelp"
												: key === "scalingAlgorithm"
													? "wizard.scaleFilterAlgorithmHelp"
													: "wizard.scaleFilterSarHelp",
										)
									: filter.kind === "UNSHARP"
										? ja
											? "サイズ: 3〜23の奇数。強度: -1.5〜1.5（正は鮮鋭化、負はぼかし）。空欄はAPIの既定値。"
											: "Matrix: odd 3–23. Strength: -1.5–1.5 (positive sharpens, negative blurs). Blank uses the API default."
										: filter.kind === "DENOISE_HQDN3D"
											? ja
												? "0以上。空欄はAPIの既定値。"
												: "Non-negative. Blank uses the API default."
											: undefined
							}
						>
							{typeof control === "string" ? (
								<Input
									id={id}
									type={control}
									step={control === "number" ? "any" : undefined}
									value={value === undefined ? "" : String(value)}
									onChange={(e) =>
										patch(
											key,
											e.target.value === ""
												? undefined
												: control === "number"
													? Number(e.target.value)
													: e.target.value,
										)
									}
								/>
							) : (
								<SelectNative
									id={id}
									value={value === undefined ? "" : String(value)}
									onChange={(e) =>
										patch(
											key,
											e.target.value === ""
												? undefined
												: key === "box" || key === "fixBounds"
													? e.target.value === "true"
													: e.target.value,
										)
									}
								>
									<option value="">{ja ? "未設定" : "Not set"}</option>
									{control.map((v) => (
										<option key={v} value={v}>
											{v}
										</option>
									))}
								</SelectNative>
							)}
						</Field>
					);
				},
			)}
			<div className="sm:col-span-2 lg:col-span-3">
				<Collapsible
					summary={ja ? "リソース情報" : "Resource details"}
					deferContent
				>
					<div className="grid gap-3 sm:grid-cols-2">
						<Field label={t("common.name")} htmlFor={`${idBase}-name`}>
							<Input
								id={`${idBase}-name`}
								value={filter.name ?? ""}
								onChange={(event) =>
									patch("name", event.target.value || undefined)
								}
							/>
						</Field>
						<Field
							label={t("wizard.description")}
							htmlFor={`${idBase}-description`}
						>
							<Textarea
								id={`${idBase}-description`}
								rows={2}
								value={filter.description ?? ""}
								onChange={(event) =>
									patch("description", event.target.value || undefined)
								}
							/>
						</Field>
					</div>
				</Collapsible>
			</div>
		</div>
	);
}
