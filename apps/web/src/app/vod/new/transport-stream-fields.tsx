"use client";

import {
	BROADCAST_TS_PROGRAM_DEFAULTS,
	type BroadcastTsMuxingConfiguration,
	type TsMuxingConfiguration,
} from "@bitovp/core";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import type { WizardMuxing } from "./build-plan";
import { Collapsible, OptionsGrid } from "./wizard-fields";

type Configuration = TsMuxingConfiguration & BroadcastTsMuxingConfiguration;
type Options = Pick<
	WizardMuxing,
	| "tsConfiguration"
	| "broadcastTsConfiguration"
	| "minimumSegmentLength"
	| "startOffset"
>;

function NumericSetting({
	id,
	label,
	value,
	onChange,
	min,
	max,
	placeholder,
	step = 1,
}: {
	id: string;
	label: string;
	value?: number;
	onChange: (next: number | undefined) => void;
	min: number;
	max?: number;
	placeholder?: string;
	step?: number | "any";
}) {
	return (
		<Field label={label} htmlFor={id}>
			<Input
				id={id}
				type="number"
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

/** Provider IDs come from the same rendition keys that this output packages. */
export function TransportStreamFields({
	idBase,
	kind,
	value,
	trackKeys,
	onChange,
}: {
	idBase: string;
	kind: "TS" | "BROADCAST_TS";
	value: Options;
	trackKeys: readonly string[];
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
				<OptionsGrid
					idBase={base}
					value={{
						variableMuxRate: value.broadcastTsConfiguration?.variableMuxRate,
					}}
					fields={[
						{
							key: "variableMuxRate",
							labelKey: "transportStream.variableMuxRate",
							control: "bool",
						},
					]}
					onChange={({ variableMuxRate }) => patchSettings({ variableMuxRate })}
				/>
			) : null}
		</Collapsible>
	);
}
