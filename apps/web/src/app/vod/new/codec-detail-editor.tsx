"use client";

import { CODEC_OPTIONS, type DetailCodec } from "@bitovp/core";
import { type ReactNode, useState } from "react";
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

type GroupContent = {
	group: CodecFieldGroup;
	keys: readonly string[];
	content: ReactNode;
	configured?: boolean;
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

const PAIRED_ROWS = new Set([
	"minBitrate",
	"minGop",
	"minKeyframeInterval",
	"qpMin",
	"sampleAspectRatioNumerator",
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

function countDefined(values: readonly unknown[]): number {
	return values.filter((value) => value !== undefined).length;
}

/** The same flat, functional sections serve VOD and Live. */
export function CodecDetailEditor<T extends object>({
	idBase,
	codec,
	value,
	baseFields = [],
	colorFields,
	preset,
	presetControl,
	extraGroup,
	onChange,
}: {
	idBase: string;
	codec: DetailCodec;
	value: T;
	baseFields?: readonly OptionFieldSpec[];
	colorFields?: ColorFieldGroups;
	preset?: string | null;
	presetControl?: ReactNode;
	extraGroup?: GroupContent;
	onChange: (value: T) => void;
}) {
	const { locale, t } = useT();
	const copy = CODEC_DETAIL_COPY[locale];
	const [search, setSearch] = useState("");
	const [expanded, setExpanded] = useState<
		Partial<Record<CodecFieldGroup, boolean>>
	>({});
	const query = search.trim().toLocaleLowerCase();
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
	const matches = (...terms: string[]) =>
		terms.some((term) => term.toLocaleLowerCase().includes(query));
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
				) : null}
			</div>
		);
	}

	function selectFields(specs: readonly OptionFieldSpec[], prefix = "") {
		return specs.flatMap((spec) => {
			const api = `${prefix}${spec.key}`;
			const translated =
				CODEC_DETAIL_LABELS[spec.key]?.[locale === "ja" ? 1 : 0];
			const label =
				spec.labelKey && !UNIT_LABELS.has(spec.key)
					? t(spec.labelKey)
					: (translated ?? spec.label ?? spec.key);
			if (!matches(api, label, translated ?? "")) return [];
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
			return [
				{
					...spec,
					label,
					help: fieldHelp(api, help, defaultValue),
					placeholder: defaultValue,
					defaultLabel: defaultValue
						? `${copy.unset} · ${defaultValue}`
						: copy.unset,
					startsRow: !prefix && PAIRED_ROWS.has(spec.key),
				},
			];
		});
	}

	const selectedRatio = selectFields(DAR_FIELDS, "displayAspectRatio.");
	const selectedCaptions = selectFields(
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
	const selectedColor = selectFields(colorFields?.output ?? [], "colorConfig.");
	const selectedInputColor = selectFields(
		colorFields?.input ?? [],
		"colorConfig.",
	);
	const hasPreset =
		Boolean(presetControl) &&
		matches("presetConfiguration", t("wizard.presetConfiguration"));
	const hasPartitions =
		codec === "H264" && matches("partitions", copy.partitions);
	const nestedControls: Partial<Record<CodecFieldGroup, boolean>> = {
		basic: hasPreset,
		analysis: hasPartitions,
		pixels: selectedRatio.length > 0,
		captions: isH26x && selectedCaptions.length > 0,
		color: selectedColor.length > 0 || selectedInputColor.length > 0,
	};
	const nestedValues: Partial<Record<CodecFieldGroup, number>> = {
		analysis: Number(partitions.length > 0),
		pixels: countDefined(Object.values(ratio)),
		captions: countDefined(Object.values(captions)),
		color: countDefined(Object.values(color)),
	};
	const groups = CODEC_FIELD_GROUPS.flatMap((group) => {
		const selected = selectFields(
			group.fields.flatMap((key) => {
				const field = fields.get(key);
				return field ? [field] : [];
			}),
		);
		const extras =
			extraGroup?.group === group.key && matches(...extraGroup.keys)
				? extraGroup
				: undefined;
		if (selected.length === 0 && !nestedControls[group.key] && !extras)
			return [];
		const configured =
			countDefined(group.fields.map((key) => record[key])) +
			(nestedValues[group.key] ?? 0) +
			Number(extras?.configured ?? false);
		return [{ group, selected, extras, configured }];
	});
	return (
		<div className="space-y-2">
			<div className="max-w-sm">
				<Field
					label={copy.search}
					htmlFor={`${idBase}-search`}
					help={copy.unknown}
				>
					<Input
						id={`${idBase}-search`}
						type="search"
						value={search}
						onChange={(event) => setSearch(event.target.value)}
					/>
				</Field>
			</div>
			{groups.length === 0 ? (
				<p className="py-2 text-sm text-zinc-400" role="status">
					{copy.noMatches}
				</p>
			) : null}
			{groups.map(({ group, selected, extras, configured }) => {
				const open =
					Boolean(query) ||
					(expanded[group.key] ?? (group.key === "basic" || configured > 0));
				return (
					<details
						key={group.key}
						className="rounded-md border border-zinc-800"
						open={open}
						onToggle={(event) => {
							if (query || event.target !== event.currentTarget) return;
							const next = event.currentTarget.open;
							if (next !== open) {
								setExpanded((previous) => ({ ...previous, [group.key]: next }));
							}
						}}
					>
						<summary className="cursor-pointer px-3 py-2 font-medium text-sm text-zinc-200">
							<span>{group.title[locale]}</span>
							{configured > 0 ? (
								<span className="ml-2 text-xs text-zinc-400">
									{locale === "ja"
										? `設定済み ${configured}`
										: `${configured} set`}
								</span>
							) : null}
						</summary>
						<div className="space-y-3 border-zinc-800 border-t p-3">
							{group.key === "basic" && hasPreset ? (
								<div className="max-w-sm">{presetControl}</div>
							) : null}
							{selected.length > 0 ? (
								<OptionsGrid
									idBase={idBase}
									showHelp={open}
									value={value}
									fields={selected}
									onChange={onChange}
								/>
							) : null}
							{group.key === "pixels" && selectedRatio.length > 0 ? (
								<OptionsGrid
									idBase={`${idBase}-dar`}
									showHelp={open}
									value={ratio}
									fields={selectedRatio}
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
									idBase={`${idBase}-captions`}
									showHelp={open}
									value={captions}
									fields={selectedCaptions.map((field) =>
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
									help={
										open
											? fieldHelp("partitions", copy.partitionsHelp)
											: undefined
									}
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
							{group.key === "color" && selectedColor.length > 0 ? (
								<OptionsGrid
									idBase={`${idBase}-color`}
									showHelp={open}
									value={color}
									fields={selectedColor}
									onChange={(next) => update("colorConfig", next)}
								/>
							) : null}
							{group.key === "color" && selectedInputColor.length > 0 ? (
								<div className="space-y-2 border-zinc-800 border-t pt-3">
									<h4 className="font-medium text-sm">
										{t("wizard.inputColorOverrides")}
									</h4>
									<OptionsGrid
										idBase={`${idBase}-color`}
										showHelp={open}
										value={color}
										fields={selectedInputColor}
										onChange={(next) => update("colorConfig", next)}
									/>
								</div>
							) : null}
							{extras ? extras.content : null}
						</div>
					</details>
				);
			})}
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
