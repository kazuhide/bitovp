"use client";

import {
	BROADCAST_TS_CLOCK_MAX,
	BROADCAST_TS_PROGRAM_DEFAULTS,
	BROADCAST_TS_RAI_UNITS,
	type BroadcastTsMuxingConfiguration,
	type TsMuxingConfiguration,
} from "@bitovp/core";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input, SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import type { WizardMuxing } from "./build-plan";
import {
	COMPACT_NUMBER_INPUT_CLASS,
	Collapsible,
	type OptionFieldSpec,
	OptionsGrid,
	RowRemoveButton,
} from "./wizard-fields";

type Configuration = TsMuxingConfiguration & BroadcastTsMuxingConfiguration;
type Options = Pick<
	WizardMuxing,
	| "tsConfiguration"
	| "broadcastTsConfiguration"
	| "minimumSegmentLength"
	| "startOffset"
	| "segmentLength"
	| "broadcastSubtitleTracks"
>;

function NumericSetting({
	id,
	label,
	value,
	onChange,
	min,
	max,
	placeholder,
	help,
	step = 1,
}: {
	id: string;
	label: string;
	value?: number;
	onChange: (next: number | undefined) => void;
	min: number;
	max?: number;
	placeholder?: string;
	help?: string;
	step?: number | "any";
}) {
	return (
		<Field label={label} htmlFor={id} help={help}>
			<Input
				id={id}
				type="number"
				className={COMPACT_NUMBER_INPUT_CLASS}
				min={min}
				max={max}
				step={step}
				value={value ?? ""}
				placeholder={placeholder}
				onChange={(event) =>
					onChange(
						event.target.value === "" ? undefined : Number(event.target.value),
					)
				}
			/>
		</Field>
	);
}

function BroadcastSubtitleFields({
	idBase,
	sources,
	tracks,
	onChange,
}: {
	idBase: string;
	sources: readonly string[];
	tracks: NonNullable<WizardMuxing["broadcastSubtitleTracks"]>;
	onChange: (tracks: WizardMuxing["broadcastSubtitleTracks"]) => void;
}) {
	const { t } = useT();
	const unused = sources.find(
		(key) => !tracks.some((track) => track.sourceKey === key),
	);
	const set = (index: number, next: (typeof tracks)[number]) =>
		onChange(tracks.map((track, i) => (i === index ? next : track)));
	return (
		<div className="space-y-3">
			{tracks.map((track, index) => {
				const id = `${idBase}-${index}`;
				const choices = sources.filter(
					(key) =>
						!tracks.some((other, i) => i !== index && other.sourceKey === key),
				);
				return (
					<fieldset
						className="space-y-3 rounded-md border border-zinc-800 p-3"
						key={index}
					>
						<legend className="px-1 text-sm">
							{t("transportStream.dvbSubtitle")}
						</legend>
						<Field label={t("wizard.selectStream")} htmlFor={id}>
							<SelectNative
								id={id}
								value={track.sourceKey}
								onChange={(e) =>
									set(index, {
										...track,
										sourceKey: e.currentTarget.value,
										streamKey: undefined,
									})
								}
							>
								{!choices.includes(track.sourceKey) && (
									<option value={track.sourceKey} disabled>
										{track.sourceKey}
									</option>
								)}
								{choices.map((key) => (
									<option key={key} value={key}>
										{key}
									</option>
								))}
							</SelectNative>
						</Field>
						<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
							<NumericSetting
								id={`${id}-pid`}
								label={t("transportStream.subtitlePacketIdentifier")}
								min={16}
								max={8190}
								value={track.packetIdentifier}
								onChange={(packetIdentifier) =>
									set(index, { ...track, packetIdentifier })
								}
							/>
							<NumericSetting
								id={`${id}-rate`}
								label={t("transportStream.subtitleRate")}
								min={0}
								max={60_000_000}
								value={track.rate}
								help={t("transportStream.subtitleRateHint")}
								onChange={(rate) => set(index, { ...track, rate })}
							/>
						</div>
						<RowRemoveButton
							label={t("common.deleteAria", {
								resource: t("transportStream.dvbSubtitle"),
							})}
							onClick={() => {
								const next = tracks.filter((_, i) => index !== i);
								onChange(next.length ? next : undefined);
							}}
						/>
					</fieldset>
				);
			})}
			{unused ? (
				<Button
					type="button"
					variant="secondary"
					size="sm"
					onClick={() => onChange([...tracks, { sourceKey: unused }])}
				>
					{t("transportStream.addDvbSubtitle")}
				</Button>
			) : sources.length === 0 && tracks.length === 0 ? (
				<p className="text-xs text-zinc-400">
					{t("transportStream.dvbSourceHint")}
				</p>
			) : null}
		</div>
	);
}

/** Provider IDs come from the same rendition keys that this output packages. */
export function TransportStreamFields({
	idBase,
	kind,
	value,
	trackKeys,
	trackCodecs = {},
	dvbSources = [],
	onChange,
}: {
	idBase: string;
	kind: "TS" | "BROADCAST_TS";
	value: Options;
	trackKeys: readonly string[];
	trackCodecs?: Readonly<Record<string, string | undefined>>;
	dvbSources?: readonly string[];
	onChange: (patch: Options) => void;
}) {
	const { t } = useT();
	const broadcast = kind === "BROADCAST_TS";
	const configuration = broadcast
		? value.broadcastTsConfiguration
		: value.tsConfiguration;
	const trackPids = new Map(Object.entries(configuration?.streamPids ?? {}));
	const patchSettings = (patch: Partial<Configuration>) => {
		const next = { ...configuration, ...patch };
		const saved = Object.values(next).some((value) => value !== undefined)
			? next
			: undefined;
		onChange(
			broadcast
				? { broadcastTsConfiguration: saved }
				: { tsConfiguration: saved },
		);
	};
	const setPid = (key: string, pid: number | undefined) => {
		const pids = new Map(trackPids);
		if (pid === undefined) pids.delete(key);
		else pids.set(key, pid);
		patchSettings({
			streamPids: pids.size > 0 ? Object.fromEntries(pids) : undefined,
		});
	};
	const patchTrack = (
		key: string,
		next: NonNullable<BroadcastTsMuxingConfiguration["trackSettings"]>[string],
	) => {
		const table = new Map(
			Object.entries(value.broadcastTsConfiguration?.trackSettings ?? {}),
		);
		if (Object.values(next).some((value) => value !== undefined))
			table.set(key, next);
		else table.delete(key);
		patchSettings({
			trackSettings: table.size ? Object.fromEntries(table) : undefined,
		});
	};
	const base = `${idBase}-transport`;
	return (
		<Collapsible summary={t("transportStream.title")}>
			<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
				<NumericSetting
					id={`${base}-program`}
					label={t("transportStream.programNumber")}
					min={1}
					max={65535}
					value={configuration?.programNumber}
					placeholder={
						broadcast
							? String(BROADCAST_TS_PROGRAM_DEFAULTS.programNumber)
							: undefined
					}
					onChange={(programNumber) => patchSettings({ programNumber })}
				/>
				<NumericSetting
					id={`${base}-pmt`}
					label={t("transportStream.pmtPid")}
					min={broadcast ? 10 : 16}
					max={8190}
					value={configuration?.pmtPid}
					placeholder={
						broadcast
							? String(BROADCAST_TS_PROGRAM_DEFAULTS.pidForPMT)
							: undefined
					}
					onChange={(pmtPid) => patchSettings({ pmtPid })}
				/>
				{kind === "TS" ? (
					<NumericSetting
						id={`${base}-pcr`}
						label={t("transportStream.pcrPid")}
						min={16}
						max={8190}
						value={value.tsConfiguration?.pcrPid}
						onChange={(pcrPid) => patchSettings({ pcrPid })}
					/>
				) : null}
				<NumericSetting
					id={`${base}-pcr-interval`}
					label={t("transportStream.pcrInterval")}
					min={1}
					max={broadcast ? 100 : 65535}
					value={configuration?.pcrInterval}
					onChange={(pcrInterval) => patchSettings({ pcrInterval })}
				/>
				{trackKeys.map((key, index) => (
					<NumericSetting
						key={key}
						id={`${base}-pid-${index}`}
						label={t("transportStream.streamPid", { stream: key })}
						min={16}
						max={8190}
						value={trackPids.get(key)}
						onChange={(pid) => setPid(key, pid)}
					/>
				))}
				{kind === "TS" ? (
					<>
						<NumericSetting
							id={`${base}-min-segment`}
							label={t("transportStream.minimumSegmentLength")}
							min={0}
							step="any"
							value={value.minimumSegmentLength}
							onChange={(minimumSegmentLength) =>
								onChange({ minimumSegmentLength })
							}
						/>
						<NumericSetting
							id={`${base}-start-offset`}
							label={t("transportStream.timestampOffset")}
							min={0}
							value={value.startOffset}
							onChange={(startOffset) => onChange({ startOffset })}
						/>
					</>
				) : (
					<>
						<NumericSetting
							id={`${base}-segment-length`}
							label={t("wizard.segmentLengthS")}
							min={0.001}
							step="any"
							value={value.segmentLength}
							onChange={(segmentLength) => onChange({ segmentLength })}
						/>
						<NumericSetting
							id={`${base}-muxrate`}
							label={t("transportStream.muxrate")}
							min={0}
							max={1_000_000_000}
							step="any"
							value={value.broadcastTsConfiguration?.muxrate}
							onChange={(muxrate) => patchSettings({ muxrate })}
						/>
						<NumericSetting
							id={`${base}-pat-rate`}
							label={t("transportStream.patRate")}
							min={0.001}
							max={1000}
							step="any"
							value={value.broadcastTsConfiguration?.patRepetitionRatePerSec}
							onChange={(patRepetitionRatePerSec) =>
								patchSettings({ patRepetitionRatePerSec })
							}
						/>
						<NumericSetting
							id={`${base}-pmt-rate`}
							label={t("transportStream.pmtRate")}
							min={0.001}
							max={1000}
							step="any"
							value={value.broadcastTsConfiguration?.pmtRepetitionRatePerSec}
							onChange={(pmtRepetitionRatePerSec) =>
								patchSettings({ pmtRepetitionRatePerSec })
							}
						/>
					</>
				)}
			</div>
			{broadcast ? (
				<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
					{(
						[
							["initialProgramClockReference", "transportStream.initialPcr"],
							["initialPresentationTimeStamp", "transportStream.initialPts"],
						] as const
					).map(([key, label]) => (
						<NumericSetting
							key={key}
							id={`${base}-${key}`}
							label={t(label)}
							min={0}
							max={BROADCAST_TS_CLOCK_MAX[key]}
							step="any"
							value={value.broadcastTsConfiguration?.[key]}
							onChange={(next) => patchSettings({ [key]: next })}
						/>
					))}
					{trackKeys.map((key, i) => (
						<Field
							key={key}
							label={t("transportStream.alignPes", { stream: key })}
							htmlFor={`${base}-alignPes-${i}`}
						>
							<SelectNative
								id={`${base}-alignPes-${i}`}
								value={String(
									value.broadcastTsConfiguration?.trackAlignPes?.[key] ?? "",
								)}
								onChange={(event) => {
									const next = {
										...value.broadcastTsConfiguration?.trackAlignPes,
									};
									if (event.target.value === "") delete next[key];
									else next[key] = event.target.value === "true";
									patchSettings({
										trackAlignPes: Object.keys(next).length ? next : undefined,
									});
								}}
							>
								<option value="">{t("wizard.default")}</option>
								<option value="true">{t("streamConditions.yes")}</option>
								<option value="false">{t("streamConditions.no")}</option>
							</SelectNative>
						</Field>
					))}
				</div>
			) : null}
			{broadcast ? (
				<OptionsGrid
					compact
					idBase={base}
					value={{
						variableMuxRate: value.broadcastTsConfiguration?.variableMuxRate,
						insertProgramClockRefOnPes:
							value.broadcastTsConfiguration?.insertProgramClockRefOnPes,
					}}
					fields={[
						{
							key: "variableMuxRate",
							labelKey: "transportStream.variableMuxRate",
							control: "bool",
						},
						{
							key: "insertProgramClockRefOnPes",
							labelKey: "transportStream.pcrOnPes",
							control: "bool",
						},
					]}
					onChange={patchSettings}
				/>
			) : null}
			{broadcast ? (
				<Collapsible summary={t("transportStream.broadcastTrackDetails")}>
					<OptionsGrid
						compact
						idBase={base}
						value={{
							stopOnError: value.broadcastTsConfiguration?.stopOnError,
							preventEmptyAdaptionFieldsInVideo:
								value.broadcastTsConfiguration
									?.preventEmptyAdaptionFieldsInVideo,
						}}
						fields={[
							{
								key: "stopOnError",
								labelKey: "transportStream.stopOnError",
								control: "bool",
							},
							...(Object.values(trackCodecs).includes("H264")
								? [
										{
											key: "preventEmptyAdaptionFieldsInVideo",
											labelKey: "transportStream.noEmptyAdaptation",
											hintKey: "transportStream.noEmptyAdaptationHint",
											control: "bool",
										} satisfies OptionFieldSpec,
									]
								: []),
						]}
						onChange={patchSettings}
					/>
					{trackKeys.map((key, i) => {
						const codec = trackCodecs[key];
						const fields: OptionFieldSpec[] = [
							{
								key: "startWithDiscontinuityIndicator",
								labelKey: "transportStream.initialDiscontinuity",
								control: "bool",
							},
							{
								key: "setRaiOnAu",
								labelKey: "transportStream.rai",
								control: {
									options: [...BROADCAST_TS_RAI_UNITS],
									labels: {
										NONE: t("transportStream.raiNone"),
										ALL_PES_PACKETS: t("transportStream.raiAll"),
										ACQUISITION_POINT_PACKETS: t(
											"transportStream.raiAccessPoints",
										),
										ACCORDING_TO_INPUT: t("transportStream.raiSource"),
									},
								},
							},
						];
						if (codec === "H264")
							fields.push(
								{
									key: "insertAccessUnitDelimiterInAvc",
									labelKey: "transportStream.avcAud",
									control: "bool",
								},
								{
									key: "maxDecodeDelay",
									labelKey: "transportStream.decodeDelay",
									hintKey: "transportStream.decodeDelayHint",
									control: "num",
								},
							);
						if (codec === "AC3")
							fields.push({
								key: "useATSCBufferModel",
								labelKey: "transportStream.atscBuffer",
								control: "bool",
							});
						return (
							<fieldset
								key={key}
								className="rounded-md border border-zinc-800 p-3"
							>
								<legend className="px-1 font-mono text-xs">{key}</legend>
								<OptionsGrid
									compact
									idBase={`${base}-track-${i}`}
									value={
										value.broadcastTsConfiguration?.trackSettings?.[key] ?? {}
									}
									fields={fields}
									onChange={(next) => patchTrack(key, next)}
								/>
							</fieldset>
						);
					})}
					<BroadcastSubtitleFields
						idBase={`${base}-dvb`}
						sources={dvbSources}
						tracks={value.broadcastSubtitleTracks ?? []}
						onChange={(broadcastSubtitleTracks) =>
							onChange({ broadcastSubtitleTracks })
						}
					/>
				</Collapsible>
			) : null}
		</Collapsible>
	);
}
