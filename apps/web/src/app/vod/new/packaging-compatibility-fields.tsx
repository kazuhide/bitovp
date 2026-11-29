"use client";

import { Field } from "@/components/ui/field";
import { SelectNative } from "@/components/ui/input";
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
	onChange,
}: {
	id: string;
	value?: WizardMuxing["streamConditionsMode"];
	onChange: (mode: WizardMuxing["streamConditionsMode"]) => void;
}) {
	const { t } = useT();
	return (
		<Collapsible summary={t("packagingOptions.conditionalTracks")}>
			<Field label={t("packagingOptions.whenTrackOmitted")} htmlFor={id}>
				<SelectNative
					id={id}
					value={value ?? ""}
					onChange={(event) => {
						const mode = event.target.value;
						onChange(
							mode === "DROP_STREAM" || mode === "DROP_MUXING"
								? mode
								: undefined,
						);
					}}
				>
					<option value="">{t("packagingOptions.dropOutputDefault")}</option>
					<option value="DROP_STREAM">{t("packagingOptions.dropTrack")}</option>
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
	onChange,
}: {
	idBase: string;
	value: T;
	allowInitTemplate: boolean;
	alignVideoTimestamps: boolean;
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
	if (allowInitTemplate)
		fields.push({
			key: "initSegmentNameTemplate",
			labelKey: "wizard.initSegmentNameTemplate",
			control: "text",
			hintKey: "packagingOptions.initTemplateHint",
		});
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
	return (
		<Collapsible summary={t("packagingOptions.fmp4Compatibility")}>
			<OptionsGrid
				idBase={idBase}
				value={value}
				fields={fields}
				onChange={onChange}
			/>
		</Collapsible>
	);
}
