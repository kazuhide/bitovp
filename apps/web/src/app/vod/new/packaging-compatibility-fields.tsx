"use client";

import { isValidInitSegmentNameTemplate } from "@bitovp/core";
import { Field } from "@/components/ui/field";
import { Input, SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import type { WizardMuxing } from "./build-plan";
import {
	Collapsible,
	type OptionFieldSpec,
	OptionsGrid,
} from "./wizard-fields";

export function StreamConditionsModeField({
	id,
	value,
	allowDropTrack = true,
	onChange,
}: {
	id: string;
	value?: WizardMuxing["streamConditionsMode"];
	allowDropTrack?: boolean;
	onChange: (mode: WizardMuxing["streamConditionsMode"]) => void;
}) {
	const { t } = useT();
	return (
		<Collapsible summary={t("packagingOptions.conditionalTracks")}>
			<Field
				label={t("packagingOptions.whenTrackOmitted")}
				htmlFor={id}
				error={
					!allowDropTrack && value === "DROP_STREAM"
						? t("packagingOptions.xdcamConditionalPicture")
						: undefined
				}
			>
				<SelectNative
					id={id}
					value={value ?? ""}
					onChange={(event) => {
						const mode = event.target.value;
						onChange(
							(allowDropTrack && mode === "DROP_STREAM") ||
								mode === "DROP_MUXING"
								? mode
								: undefined,
						);
					}}
				>
					<option value="">{t("packagingOptions.dropOutputDefault")}</option>
					{allowDropTrack || value === "DROP_STREAM" ? (
						<option value="DROP_STREAM" disabled={!allowDropTrack}>
							{t("packagingOptions.dropTrack")}
						</option>
					) : null}
					<option value="DROP_MUXING">
						{t("packagingOptions.dropOutput")}
					</option>
				</SelectNative>
			</Field>
		</Collapsible>
	);
}

export function XdcamFrameRateField({
	id,
	value,
	onChange,
}: {
	id: string;
	value?: 25 | 29.97;
	onChange: (rate: 25 | 29.97) => void;
}) {
	const { t } = useT();
	return (
		<Field label={t("packagingOptions.xdcamRate")} htmlFor={id}>
			<SelectNative
				id={id}
				value={value ?? 29.97}
				onChange={(event) => onChange(event.target.value === "25" ? 25 : 29.97)}
			>
				<option value={29.97}>29.97 fps</option>
				<option value={25}>25 fps</option>
			</SelectNative>
		</Field>
	);
}

export function Fmp4CompatibilityFields<
	T extends {
		initSegmentNameTemplate?: string;
		minimumSegmentLength?: number;
		ptsAlignMode?: WizardMuxing["ptsAlignMode"];
		writeDurationPerSample?: boolean;
	},
>({
	idBase,
	value,
	allowInitTemplate,
	alignVideoTimestamps,
	inline = false,
	onChange,
}: {
	idBase: string;
	value: T;
	allowInitTemplate: boolean;
	alignVideoTimestamps: boolean;
	inline?: boolean;
	onChange: (next: T) => void;
}) {
	const { t } = useT();
	const fields: OptionFieldSpec[] = [
		{
			key: "minimumSegmentLength",
			labelKey: "transportStream.minimumSegmentLength",
			control: "num",
		},
	];
	if (alignVideoTimestamps)
		fields.push({
			key: "ptsAlignMode",
			labelKey: "packagingOptions.ptsAlignMode",
			control: {
				options: ["ALIGN_ZERO_NEGATIVE_CTO"],
				labels: { ALIGN_ZERO_NEGATIVE_CTO: t("packagingOptions.alignToZero") },
			},
		});
	fields.push({
		key: "writeDurationPerSample",
		labelKey: "packagingOptions.writeDuration",
		control: "bool",
		hintKey: "packagingOptions.writeDurationHint",
	});
	const content = (
		<>
			{allowInitTemplate ? (
				<Field
					label={t("wizard.initSegmentNameTemplate")}
					htmlFor={`${idBase}-initSegmentNameTemplate`}
					help={t("packagingOptions.initTemplateHint")}
					error={
						value.initSegmentNameTemplate &&
						!isValidInitSegmentNameTemplate(value.initSegmentNameTemplate)
							? t("packagingOptions.invalidInitTemplate")
							: undefined
					}
				>
					<Input
						id={`${idBase}-initSegmentNameTemplate`}
						value={value.initSegmentNameTemplate ?? ""}
						onChange={(event) =>
							onChange({
								...value,
								initSegmentNameTemplate: event.target.value || undefined,
							})
						}
					/>
				</Field>
			) : null}
			<OptionsGrid
				compact
				idBase={idBase}
				value={value}
				fields={fields}
				onChange={onChange}
			/>
		</>
	);
	return inline ? (
		content
	) : (
		<Collapsible summary={t("packagingOptions.fmp4Compatibility")}>
			{content}
		</Collapsible>
	);
}
