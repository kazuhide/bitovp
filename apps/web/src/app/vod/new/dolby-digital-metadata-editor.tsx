import {
	DOLBY_ATMOS_DYNAMIC_RANGE_COMPRESSION_MODES,
	DOLBY_CENTER_MIX_LEVELS,
	DOLBY_DOWNMIX_MODES,
	DOLBY_DYNAMIC_RANGE_COMPRESSION_MODES,
	DOLBY_METADATA_SWITCHES,
	DOLBY_PEAK_LIMIT_MAX_DB,
	DOLBY_PEAK_LIMIT_MIN_DB,
	DOLBY_SURROUND_MIX_LEVELS,
	DOLBY_SURROUND_MODES,
	type DolbyAtmosPreprocessing,
	type DolbyDigitalMetadata,
	dolbyAtmosPreprocessing,
	dolbyChannelLayoutHasLfe,
	dolbyDigitalMetadata,
} from "@bitovp/core";
import { Field } from "@/components/ui/field";
import { Input, SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import { Collapsible } from "./wizard-fields";

const mixLevelLabels = {
	PLUS_3_DB: "+3 dB",
	PLUS_1_5_DB: "+1.5 dB",
	ZERO_DB: "0 dB",
	MINUS_1_5_DB: "−1.5 dB",
	MINUS_3_DB: "−3 dB",
	MINUS_4_5_DB: "−4.5 dB",
	MINUS_6_DB: "−6 dB",
	MINUS_INFINITY_DB: "−∞ dB",
};
const downmixLabels = {
	LO_RO: "Lo/Ro",
	LT_RT: "Lt/Rt",
	PRO_LOGIC_II: "Dolby Pro Logic II",
};

function MetadataSelect<T extends string>({
	id,
	label,
	value,
	options,
	optionLabels,
	onChange,
}: {
	id: string;
	label: string;
	value?: T;
	options: readonly T[];
	optionLabels?: Record<T, string>;
	onChange: (value: T | undefined) => void;
}) {
	const { t } = useT();
	return (
		<Field label={label} htmlFor={id}>
			<SelectNative
				id={id}
				value={value ?? ""}
				onChange={(event) =>
					onChange(options.find((option) => option === event.target.value))
				}
			>
				<option value="">{t("wizard.default")}</option>
				{options.map((option) => (
					<option key={option} value={option}>
						{optionLabels?.[option] ?? option}
					</option>
				))}
			</SelectNative>
		</Field>
	);
}

type DrcModes<T extends string> = { lineMode?: T; rfMode?: T };

function DolbyDrcFields<
	T extends (typeof DOLBY_ATMOS_DYNAMIC_RANGE_COMPRESSION_MODES)[number],
>({
	idBase,
	options,
	value,
	onChange,
}: {
	idBase: string;
	options: readonly T[];
	value: DrcModes<T> | undefined;
	onChange: (value: DrcModes<T>) => void;
}) {
	const { t } = useT();
	const compressionLabels = {
		AUTO: t("wizard.dolbyDrcAuto"),
		NONE: t("wizard.dolbyDrcNone"),
		FILM_STANDARD: t("wizard.dolbyDrcFilmStandard"),
		FILM_LIGHT: t("wizard.dolbyDrcFilmLight"),
		MUSIC_STANDARD: t("wizard.dolbyDrcMusicStandard"),
		MUSIC_LIGHT: t("wizard.dolbyDrcMusicLight"),
		SPEECH: t("wizard.dolbyDrcSpeech"),
	};
	return (
		[
			["lineMode", t("wizard.dolbyDrcLineMode")],
			["rfMode", t("wizard.dolbyDrcRfMode")],
		] as const
	).map(([name, label]) => (
		<MetadataSelect<T>
			key={name}
			id={`${idBase}-${name}`}
			label={label}
			options={options}
			optionLabels={compressionLabels}
			value={value?.[name]}
			onChange={(mode) => onChange({ ...value, [name]: mode })}
		/>
	));
}

export function DolbyAtmosDrcEditor({
	idBase,
	value,
	onChange,
}: {
	idBase: string;
	value: DolbyAtmosPreprocessing | undefined;
	onChange: (value: DolbyAtmosPreprocessing | undefined) => void;
}) {
	const { t } = useT();
	return (
		<Collapsible
			summary={t("wizard.dolbyDynamicRangeCompression")}
			deferContent
		>
			<div className="grid gap-3 sm:grid-cols-2">
				<DolbyDrcFields
					idBase={idBase}
					options={DOLBY_ATMOS_DYNAMIC_RANGE_COMPRESSION_MODES}
					value={value?.dynamicRangeCompression}
					onChange={(dynamicRangeCompression) =>
						onChange(dolbyAtmosPreprocessing({ dynamicRangeCompression }))
					}
				/>
			</div>
		</Collapsible>
	);
}

export function DolbyDigitalMetadataEditor({
	idBase,
	value,
	channelLayout,
	onChange,
}: {
	idBase: string;
	value: DolbyDigitalMetadata | undefined;
	channelLayout?: string;
	onChange: (value: DolbyDigitalMetadata | undefined) => void;
}) {
	const { locale, t } = useT();
	const {
		evolutionFrameworkControl,
		loudnessControl,
		preprocessing,
		bitstreamInfo,
		downmixing,
	} = value ?? {};
	const patch = (fields: DolbyDigitalMetadata) => {
		const next = dolbyDigitalMetadata(
			{ ...value, ...fields },
			channelLayout ?? "CL_STEREO",
		);
		onChange(Object.keys(next).length ? next : undefined);
	};
	const downmixLevels = [
		[
			"loRoCenterMixLevel",
			t("wizard.dolbyLoRoCenterMixLevel"),
			DOLBY_CENTER_MIX_LEVELS,
		],
		[
			"ltRtCenterMixLevel",
			t("wizard.dolbyLtRtCenterMixLevel"),
			DOLBY_CENTER_MIX_LEVELS,
		],
		[
			"loRoSurroundMixLevel",
			t("wizard.dolbyLoRoSurroundMixLevel"),
			DOLBY_SURROUND_MIX_LEVELS,
		],
		[
			"ltRtSurroundMixLevel",
			t("wizard.dolbyLtRtSurroundMixLevel"),
			DOLBY_SURROUND_MIX_LEVELS,
		],
	] as const;
	return (
		<Collapsible summary={t("wizard.dolbyDigitalAdvanced")} deferContent>
			<div className="grid gap-3 sm:grid-cols-2">
				<MetadataSelect
					id={`${idBase}-evolution-framework`}
					label={
						locale === "ja"
							? "Dolby Evolution Framework 制御"
							: "Evolution Framework control"
					}
					options={DOLBY_METADATA_SWITCHES}
					value={evolutionFrameworkControl}
					onChange={(evolutionFrameworkControl) =>
						patch({ evolutionFrameworkControl })
					}
				/>
				<MetadataSelect
					id={`${idBase}-loudness-mode`}
					label={t("wizard.dolbyLoudnessMode")}
					options={["PASSTHROUGH", "CORRECTION"]}
					optionLabels={{
						PASSTHROUGH: t("wizard.dolbyLoudnessPassthrough"),
						CORRECTION: t("wizard.dolbyLoudnessManual"),
					}}
					value={loudnessControl?.mode}
					onChange={(mode) =>
						patch({
							loudnessControl: mode
								? {
										mode,
										dialnorm: loudnessControl?.dialnorm,
										peakLimit: loudnessControl?.peakLimit,
										dialogueIntelligence: loudnessControl?.dialogueIntelligence,
										...(mode === "CORRECTION"
											? { regulationType: "MANUAL" }
											: {}),
									}
								: undefined,
						})
					}
				/>
				{loudnessControl ? (
					<Field
						label={t("wizard.dolbyDialnorm")}
						htmlFor={`${idBase}-dialnorm`}
					>
						<Input
							id={`${idBase}-dialnorm`}
							type="number"
							min={-31}
							max={-1}
							step={1}
							required
							value={loudnessControl.dialnorm ?? ""}
							onChange={(event) =>
								patch({
									loudnessControl: {
										...loudnessControl,
										dialnorm:
											event.target.value === ""
												? undefined
												: event.target.valueAsNumber,
									},
								})
							}
						/>
					</Field>
				) : null}
				{loudnessControl ? (
					<Field
						label={t("wizard.dolbyPeakLimit")}
						htmlFor={`${idBase}-peak-limit`}
					>
						<Input
							id={`${idBase}-peak-limit`}
							type="number"
							min={DOLBY_PEAK_LIMIT_MIN_DB}
							max={DOLBY_PEAK_LIMIT_MAX_DB}
							step="any"
							value={loudnessControl.peakLimit ?? ""}
							onChange={(event) =>
								patch({
									loudnessControl: {
										...loudnessControl,
										peakLimit:
											event.target.value === ""
												? undefined
												: event.target.valueAsNumber,
									},
								})
							}
						/>
					</Field>
				) : null}
				{loudnessControl ? (
					<MetadataSelect
						id={`${idBase}-dialogue-intelligence`}
						label={t("wizard.dialogueIntelligence")}
						options={DOLBY_METADATA_SWITCHES}
						value={loudnessControl.dialogueIntelligence}
						onChange={(dialogueIntelligence) =>
							patch({
								loudnessControl: { ...loudnessControl, dialogueIntelligence },
							})
						}
					/>
				) : null}
				<DolbyDrcFields
					idBase={idBase}
					options={DOLBY_DYNAMIC_RANGE_COMPRESSION_MODES}
					value={preprocessing?.dynamicRangeCompression}
					onChange={(dynamicRangeCompression) =>
						patch({
							preprocessing: { ...preprocessing, dynamicRangeCompression },
						})
					}
				/>
				{(
					[
						["lfeLowPassFilter", t("wizard.dolbyLfeLowPassFilter")],
						["ninetyDegreePhaseShift", t("wizard.dolbyNinetyDegreePhaseShift")],
						["threeDbAttenuation", t("wizard.dolbyThreeDbAttenuation")],
					] as const
				)
					.filter(
						([name]) =>
							name !== "lfeLowPassFilter" ||
							dolbyChannelLayoutHasLfe(channelLayout),
					)
					.map(([name, label]) => (
						<MetadataSelect
							key={name}
							id={`${idBase}-${name}`}
							label={label}
							options={DOLBY_METADATA_SWITCHES}
							value={preprocessing?.[name]}
							onChange={(setting) =>
								patch({ preprocessing: { ...preprocessing, [name]: setting } })
							}
						/>
					))}
				<MetadataSelect
					id={`${idBase}-surround`}
					label={t("wizard.dolbySurroundMode")}
					options={DOLBY_SURROUND_MODES}
					value={bitstreamInfo?.surroundMode}
					onChange={(surroundMode) =>
						patch({ bitstreamInfo: { ...bitstreamInfo, surroundMode } })
					}
				/>
				<MetadataSelect
					id={`${idBase}-surround-ex`}
					label={t("wizard.dolbySurroundExMode")}
					options={DOLBY_SURROUND_MODES}
					value={bitstreamInfo?.surroundExMode}
					onChange={(surroundExMode) =>
						patch({ bitstreamInfo: { ...bitstreamInfo, surroundExMode } })
					}
				/>
				<MetadataSelect
					id={`${idBase}-preferred-mix`}
					label={t("wizard.dolbyDownmixPreferredMode")}
					options={DOLBY_DOWNMIX_MODES}
					optionLabels={downmixLabels}
					value={downmixing?.preferredMode}
					onChange={(preferredMode) =>
						patch({ downmixing: { ...downmixing, preferredMode } })
					}
				/>
				{downmixLevels.map(([name, label, options]) => (
					<MetadataSelect
						key={name}
						id={`${idBase}-${name}`}
						label={label}
						options={options}
						optionLabels={mixLevelLabels}
						value={downmixing?.[name]}
						onChange={(level) =>
							patch({ downmixing: { ...downmixing, [name]: level } })
						}
					/>
				))}
			</div>
		</Collapsible>
	);
}
