"use client";

import { textFilterSchema } from "@bitovp/core";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input, SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import type { WizardFilter } from "./build-plan";

type TextFilter = Extract<WizardFilter, { kind: "TEXT" }>;
export type TextFilterSourceRate = {
	num: number;
	den: number;
	kind: "measured" | "prepared";
};

export function TextFilterFields({
	idBase,
	filter,
	onChange,
	sourceFrameRate,
}: {
	idBase: string;
	filter: TextFilter;
	onChange: (next: TextFilter) => void;
	sourceFrameRate?: TextFilterSourceRate;
}) {
	const { locale } = useT();
	const ja = locale === "ja";
	const showTimecode = filter.timecode !== undefined;
	const relative = filter.fontSizeExpression !== undefined;
	const sourceRate =
		sourceFrameRate && `${sourceFrameRate.num}/${sourceFrameRate.den}`;
	const sourceLabel =
		sourceFrameRate?.kind === "prepared"
			? ja
				? "準備済み素材の FPS を使用"
				: "Use prepared input FPS"
			: ja
				? "計測した平均 FPS を使用"
				: "Use measured average FPS";

	return (
		<>
			<Field
				label={ja ? "合成する内容" : "Overlay content"}
				htmlFor={`${idBase}-text-mode`}
			>
				<SelectNative
					id={`${idBase}-text-mode`}
					value={showTimecode ? "timecode" : "text"}
					onChange={(event) =>
						onChange(
							event.currentTarget.value === "timecode"
								? { ...filter, text: undefined, timecode: "00:00:00:00" }
								: {
										...filter,
										timecode: undefined,
										rate: undefined,
										text: "Text",
									},
						)
					}
				>
					<option value="text">{ja ? "テキスト" : "Text"}</option>
					<option value="timecode">
						{ja ? "フレームタイムコード" : "Frame timecode"}
					</option>
				</SelectNative>
			</Field>
			{showTimecode ? (
				<>
					<Field
						label={ja ? "開始タイムコード" : "Start timecode"}
						htmlFor={`${idBase}-timecode`}
						tooltip={
							ja
								? "HH:MM:SS:FF 形式。ドロップフレームはフレーム番号の前に ; を使います。"
								: "Enter HH:MM:SS:FF. Use a semicolon before the frame number for drop-frame."
						}
					>
						<Input
							id={`${idBase}-timecode`}
							value={filter.timecode}
							maxLength={11}
							onChange={(event) =>
								onChange({ ...filter, timecode: event.currentTarget.value })
							}
						/>
					</Field>
					<Field
						label={
							ja
								? "タイムコードのフレームレート (fps)"
								: "Timecode frame rate (fps)"
						}
						htmlFor={`${idBase}-rate`}
						tooltip={
							ja
								? "25 や 30000/1001 のように入力します。空欄の場合は、設定済みで使用可能な出力 FPS を使います。"
								: "Enter a rate such as 25 or 30000/1001. A blank field uses the configured output FPS when available."
						}
					>
						<Input
							id={`${idBase}-rate`}
							value={filter.rate ?? ""}
							maxLength={32}
							placeholder={ja ? "出力 FPS に従う" : "Use output FPS"}
							onChange={(event) =>
								onChange({
									...filter,
									rate: event.currentTarget.value || undefined,
								})
							}
						/>
						{sourceRate &&
						textFilterSchema.shape.rate.safeParse(sourceRate).success ? (
							<Button
								type="button"
								variant="secondary"
								size="sm"
								onClick={() => onChange({ ...filter, rate: sourceRate })}
							>
								{sourceLabel} ({sourceRate})
							</Button>
						) : null}
					</Field>
				</>
			) : (
				<Field label={ja ? "テキスト" : "Text"} htmlFor={`${idBase}-text`}>
					<Input
						id={`${idBase}-text`}
						value={filter.text ?? ""}
						maxLength={4096}
						onChange={(event) =>
							onChange({ ...filter, text: event.currentTarget.value })
						}
					/>
				</Field>
			)}
			<Field
				label={ja ? "文字サイズの指定" : "Font sizing"}
				htmlFor={`${idBase}-font-sizing`}
			>
				<SelectNative
					id={`${idBase}-font-sizing`}
					value={relative ? "relative" : "fixed"}
					onChange={(event) =>
						onChange(
							event.currentTarget.value === "relative"
								? { ...filter, fontSize: undefined, fontSizeExpression: "h/24" }
								: { ...filter, fontSizeExpression: undefined, fontSize: 24 },
						)
					}
				>
					<option value="fixed">{ja ? "固定 (px)" : "Fixed (px)"}</option>
					<option value="relative">
						{ja ? "映像サイズに連動する式" : "Relative expression"}
					</option>
				</SelectNative>
			</Field>
			{relative ? (
				<Field
					label={ja ? "文字サイズの式" : "Font size expression"}
					htmlFor={`${idBase}-fontSizeExpression`}
					tooltip={
						ja
							? "h、H、main_h は入力映像の高さ、w、W、main_w は幅です。h/24 は高さの 24 分の 1 です。"
							: "Use h, H, or main_h for input height and w, W, or main_w for input width. For example, h/24 uses one twenty-fourth of the height."
					}
				>
					<Input
						id={`${idBase}-fontSizeExpression`}
						value={filter.fontSizeExpression}
						maxLength={256}
						onChange={(event) =>
							onChange({
								...filter,
								fontSizeExpression: event.currentTarget.value,
							})
						}
					/>
				</Field>
			) : (
				<Field
					label={ja ? "文字サイズ (px)" : "Font size (px)"}
					htmlFor={`${idBase}-fontSize`}
				>
					<Input
						id={`${idBase}-fontSize`}
						type="number"
						min={1}
						step={1}
						value={filter.fontSize ?? ""}
						onChange={(event) =>
							onChange({
								...filter,
								fontSize:
									event.currentTarget.value === ""
										? undefined
										: event.currentTarget.valueAsNumber,
							})
						}
					/>
				</Field>
			)}
		</>
	);
}
