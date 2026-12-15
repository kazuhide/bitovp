"use client";

import { CODEC_OPTIONS, type DetailCodec } from "@bitovp/core";
import type { ReactNode } from "react";
import { Field } from "@/components/ui/field";
import { Input, SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import { CODEC_DETAIL_FIELDS } from "./codec-detail-fields";
import {
	CODEC_DETAIL_COPY,
	CODEC_DETAIL_LABELS,
	CODEC_FIELD_GROUPS,
	type CodecFieldGroup,
} from "./codec-detail-presentation";
import { codecPresetDefaults } from "./codec-preset-defaults";
import {
	Collapsible,
	type OptionFieldSpec,
	OptionsGrid,
} from "./wizard-fields";

const JAPANESE_HELP: Record<string, string> = {
	accessUnitDelimiter: "各アクセスユニットの先頭に区切り（AUD）を挿入します。",
	bPyramid: "B フレームを参照フレームとして使用できるようにします。",
	autoLevelSetup:
		"maxBitrateやbufsizeを指定すると、レベルから算出する上限より指定値が優先されます。",
	nalHrd:
		"仮想参照デコーダー（HRD）へバッファー情報を通知します。0より大きいbufsizeが必要です。",
	pixelFormat:
		"出力映像の画素形式、ビット深度、色差サンプリングです。エンコーダーとプロファイルが対応する組み合わせを選んでください。",
	allowedRADLBeforeIDR:
		"固定のキーフレーム間隔が必要です。bframes以下に設定してください。",
	gopLookahead:
		"キーフレームの区切りを探す先読みフレーム数です。rcLookahead以下に設定してください。",
	lookaheadSlices:
		"先読みを並列化する分割数（0〜16）です。値を増やすと処理が速くなる一方、判断の精度が下がる場合があります。",
	maxMerge: "マージ候補の最大数（1〜5）です。",
	rateDistortionLevelForModeDecision:
		"符号化モードの比較にかける処理量（0〜4）です。値を増やすと処理時間が長くなります。",
	automaticAltRefFramesEnabled: "2パスエンコードで使用できます。",
	clientBufferSize: "クライアント側バッファーの長さです。単位はミリ秒です。",
	clientInitialBufferSize: "初期バッファーの長さです。単位はミリ秒です。",
	maxIntraRate:
		"Iフレームの最大ビットレートを割合（％）で指定します。0は無制限です。",
	targetLevel:
		"255はレベル指定を無効にします。10はレベル1.0、11は1.1を表します。",
	tileRows: "タイルの行数を2の指数で指定します。0は1行、1は2行、2は4行です。",
};

type ColorFieldGroups = {
	output: readonly OptionFieldSpec[];
	input: readonly OptionFieldSpec[];
};

const DAR_FIELDS: OptionFieldSpec[] = [
	{ key: "numerator", labelKey: "wizard.darNumerator", control: "num" },
	{ key: "denominator", labelKey: "wizard.darDenominator", control: "num" },
];

const UNIT_LABELS = new Set([
	"minKeyframeInterval",
	"maxKeyframeInterval",
	"rcLookahead",
]);

type Captions = {
	passthroughActivated?: boolean;
	passthroughMode?: string;
};

function captionFields(
	passthrough: string,
	passthroughMode: string,
	labels: Record<string, string>,
): OptionFieldSpec[] {
	return [
		{ key: "passthroughActivated", label: passthrough, control: "bool" },
		{
			key: "passthroughMode",
			label: passthroughMode,
			control: { options: CODEC_OPTIONS.PassthroughMode, labels },
		},
	];
}

/** Render existing codec controls and additional API options by purpose. */
export function CodecDetailEditor<T extends object>({
	idBase,
	codec,
	value,
	baseFields = [],
	colorFields,
	preset,
	presetControl,
	colorAddon,
	onChange,
}: {
	idBase: string;
	codec: DetailCodec;
	value: T;
	baseFields?: readonly OptionFieldSpec[];
	colorFields?: ColorFieldGroups;
	preset?: string | null;
	presetControl?: ReactNode;
	colorAddon?: ReactNode;
	onChange: (value: T) => void;
}) {
	const { locale, t } = useT();
	const copy = CODEC_DETAIL_COPY[locale];
	const record = value as Record<string, unknown>;
	const ratio = (record.displayAspectRatio ?? {}) as Record<string, unknown>;
	const captions = (record.cea608708SubtitleConfig ?? {}) as Captions;
	const color = (record.colorConfig ?? {}) as Record<string, unknown>;
	const defaults = codecPresetDefaults(codec, preset);
	const isH26x = codec === "H264" || codec === "H265";
	const fields = new Map(
		[...CODEC_DETAIL_FIELDS[codec], ...baseFields].map((field) => [
			field.key,
			field,
		]),
	);
	if (presetControl) fields.delete("presetConfiguration");
	const update = (key: string, next: unknown) =>
		onChange({ ...record, [key]: next } as T);

	function fieldHelp(api: string, help?: ReactNode, defaultValue?: string) {
		return (
			<div className="space-y-2">
				{help ? <p>{help}</p> : null}
				<p>
					{copy.param} <code className="break-all font-mono">{api}</code>
				</p>
				{defaultValue && defaults ? (
					<p>
						{copy.unset} · {defaultValue} ·{" "}
						<a
							className="underline"
							href={defaults.source}
							target="_blank"
							rel="noreferrer"
						>
							{copy.preset}
						</a>
					</p>
				) : (
					<p>{copy.unknown}</p>
				)}
			</div>
		);
	}

	function presentFields(specs: readonly OptionFieldSpec[], prefix = "") {
		return specs.map((spec) => {
			const api = `${prefix}${spec.key}`;
			const translated =
				CODEC_DETAIL_LABELS[spec.key]?.[locale === "ja" ? 1 : 0];
			const label =
				spec.labelKey && !UNIT_LABELS.has(spec.key)
					? t(spec.labelKey)
					: (translated ?? spec.label ?? spec.key);
			const presetValue = prefix ? undefined : defaults?.fields[spec.key];
			const defaultValue =
				typeof presetValue === "boolean"
					? presetValue
						? copy.enabled
						: copy.disabled
					: presetValue === undefined
						? undefined
						: String(presetValue);
			const help =
				(locale === "ja" ? JAPANESE_HELP[spec.key] : undefined) ??
				spec.help ??
				(spec.hintKey ? t(spec.hintKey) : undefined);
			return {
				...spec,
				label,
				help: fieldHelp(api, help, defaultValue),
				placeholder: defaultValue ?? spec.placeholder,
				defaultLabel: defaultValue
					? `${copy.unset} · ${defaultValue}`
					: copy.unset,
			};
		});
	}

	const ratioFields = presentFields(DAR_FIELDS, "displayAspectRatio.");
	const captionOptions = presentFields(
		captionFields(copy.passthrough, copy.passthroughMode, {
			VIDEO_STREAM: copy.embedded,
			CAPTION_STREAM: copy.captionStream,
		}).filter(
			(field) =>
				field.key === "passthroughActivated" ||
				captions.passthroughActivated !== undefined,
		),
		"cea608708SubtitleConfig.",
	);
	const partitions = Array.isArray(record.partitions)
		? (record.partitions as string[])
		: [];
	const outputColorFields = presentFields(
		colorFields?.output ?? [],
		"colorConfig.",
	);
	const inputColorFields = presentFields(
		colorFields?.input ?? [],
		"colorConfig.",
	);
	const hasPartitions = codec === "H264";
	const nestedControls: Partial<Record<CodecFieldGroup, boolean>> = {
		analysis: hasPartitions,
		pixels: true,
		captions: isH26x && captionOptions.length > 0,
		color:
			outputColorFields.length > 0 ||
			inputColorFields.length > 0 ||
			Boolean(colorAddon),
	};
	const groups = CODEC_FIELD_GROUPS.flatMap((group) => {
		const firstField = group.key === "basic" ? presetControl : undefined;
		const selected = presentFields(
			group.fields.flatMap((key) => {
				const field = fields.get(key);
				return field ? [field] : [];
			}),
		);
		return firstField || selected.length > 0 || nestedControls[group.key]
			? [{ group, selected, firstField }]
			: [];
	});
	return (
		<div className="space-y-4">
			{groups.map(({ group, selected, firstField }) => (
				<section
					key={group.key}
					className="space-y-3 border-zinc-800 border-t pt-3 first:border-t-0 first:pt-0"
				>
					<h3 className="font-medium text-xs text-zinc-400">
						{group.title[locale]}
					</h3>
					{firstField || selected.length > 0 ? (
						<OptionsGrid
							twoColumns
							idBase={idBase}
							value={value}
							fields={selected}
							firstField={firstField}
							onChange={onChange}
						/>
					) : null}
					{group.key === "pixels" ? (
						<OptionsGrid
							twoColumns
							idBase={`${idBase}-dar`}
							value={ratio}
							fields={ratioFields}
							onChange={(next) =>
								update(
									"displayAspectRatio",
									Object.values(next).some((entry) => entry !== undefined)
										? next
										: undefined,
								)
							}
						/>
					) : null}
					{group.key === "captions" ? (
						<OptionsGrid
							twoColumns
							idBase={`${idBase}-captions`}
							value={captions}
							fields={captionOptions.map((field) =>
								field.key === "passthroughActivated"
									? {
											...field,
											help: fieldHelp(
												"cea608708SubtitleConfig.passthroughActivated",
												copy.passthroughHelp,
											),
										}
									: field,
							)}
							onChange={(next) =>
								update(
									"cea608708SubtitleConfig",
									next.passthroughActivated === undefined
										? undefined
										: {
												...next,
												passthroughMode:
													captions.passthroughActivated === undefined
														? (next.passthroughMode ?? "VIDEO_STREAM")
														: next.passthroughMode,
											},
								)
							}
						/>
					) : null}
					{group.key === "analysis" && hasPartitions ? (
						<Field
							label={copy.partitions}
							htmlFor={`${idBase}-partitions`}
							help={fieldHelp("partitions", copy.partitionsHelp)}
						>
							<SelectNative
								multiple
								className="h-32"
								id={`${idBase}-partitions`}
								value={partitions}
								onChange={(event) => {
									const options = Array.from(
										event.target.selectedOptions,
										(option) => option.value,
									);
									update(
										"partitions",
										options.length > 0 ? options : undefined,
									);
								}}
							>
								{CODEC_OPTIONS.H264Partition.map((option) => (
									<option key={option} value={option}>
										{option}
									</option>
								))}
							</SelectNative>
						</Field>
					) : null}
					{group.key === "color" && outputColorFields.length > 0 ? (
						<OptionsGrid
							twoColumns
							idBase={`${idBase}-color`}
							value={color}
							fields={outputColorFields}
							onChange={(next) => update("colorConfig", next)}
						/>
					) : null}
					{group.key === "color" && inputColorFields.length > 0 ? (
						<div className="space-y-2 border-zinc-800 border-t pt-3">
							<h4 className="font-medium text-sm">
								{t("wizard.inputColorOverrides")}
							</h4>
							<OptionsGrid
								twoColumns
								idBase={`${idBase}-color`}
								value={color}
								fields={inputColorFields}
								onChange={(next) => update("colorConfig", next)}
							/>
						</div>
					) : null}
					{group.key === "color" ? colorAddon : null}
				</section>
			))}
		</div>
	);
}

export function AudioCutoffEditor({
	id,
	value,
	onChange,
}: {
	id: string;
	value: number | undefined;
	onChange: (value: number | undefined) => void;
}) {
	const { locale } = useT();
	return (
		<Collapsible
			summary={locale === "ja" ? "音声の詳細設定" : "Audio advanced settings"}
		>
			<Field
				label={
					locale === "ja" ? "カットオフ周波数 (Hz)" : "Cutoff frequency (Hz)"
				}
				htmlFor={id}
				help={
					locale === "ja"
						? "エンコーダーを通過する音声の最高周波数です。空欄はAPIの既定値を使います。"
						: "Highest audio frequency passed by the encoder. Leave blank to use the API default."
				}
			>
				<Input
					id={id}
					type="number"
					min={0}
					value={value ?? ""}
					onChange={(event) =>
						onChange(
							event.target.value === ""
								? undefined
								: Number(event.target.value),
						)
					}
				/>
			</Field>
		</Collapsible>
	);
}
