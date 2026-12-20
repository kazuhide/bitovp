"use client";

import type { CredentialSummaryWire } from "@bitovp/core";
import { SRT_LISTENER_PORTS } from "@bitovp/core";
import { STATIC_INGEST_URL } from "@/app/live/feeders/feeder-shared";
import {
	COMPACT_NUMBER_INPUT_CLASS,
	RowRemoveButton,
} from "@/app/vod/new/wizard-fields";
import { CopyableId } from "@/components/copyable-id";
import { Button } from "@/components/ui/button";
import { Field, FieldRow, FieldRowAction } from "@/components/ui/field";
import { HelpOverlay } from "@/components/ui/help-overlay";
import { Input, SelectNative } from "@/components/ui/input";
import { NewCredentialLink } from "@/components/ui/new-credential-link";
import { WizardSectionHeader } from "@/components/wizard-section-header";
import type { MessageKey } from "@/lib/i18n";
import { useT } from "@/lib/i18n/context";
import type {
	LiveInputKind,
	LiveSrtBackupRow,
	LiveWizardState,
} from "./build-live-plan";
import {
	staticPointFallbackName,
	streamKeyManagedByIngestPoint,
} from "./build-live-plan";
import { ReservedKeyPicker } from "./reserved-key-picker";
import type { RtmpSelection } from "./rtmp-input";
import { RtmpInputPicker } from "./rtmp-input-picker";
import { clearReservedKeySelection } from "./static-key-choice";

type InputSectionProps = {
	rtmpChoice?: RtmpSelection;
	onAccount?: () => void;
	onRemovePoint?: (
		point: LiveWizardState["redundantRtmp"]["staticIngestPoints"][number],
	) => void;
	state: LiveWizardState;
	accountLabel?: string;
	reservationNames?: Record<string, string>;
	credentials: CredentialSummaryWire[];
	onPatch: (partial: Partial<LiveWizardState>) => void;
};

const INPUT_KINDS: {
	value: LiveInputKind;
	labelKey: MessageKey;
	hintKey: MessageKey;
}[] = [
	{
		value: "REDUNDANT_RTMP",
		labelKey: "ui.redundantRtmp",
		hintKey: "ui.multipleIngestPointsWithAutomaticFailover",
	},
	{
		value: "RTMP",
		labelKey: "ui.rtmp",
		hintKey: "ui.accountDefaultRtmpInputResolvedByListing",
	},
	{
		value: "SRT",
		labelKey: "ui.srt",
		hintKey: "ui.listenerBitmovinListensOrCallerBitmovinDials",
	},
	{ value: "ZIXI", labelKey: "ui.zixi", hintKey: "ui.zixiBroadcasterPull" },
	{
		value: "HLS",
		labelKey: "ui.hlsPull",
		hintKey: "ui.bitmovinPullsAnHlsSourceUrl",
	},
];

function numberOrUndefined(raw: string): number | undefined {
	return raw === "" ? undefined : Number(raw);
}

export function InputSection({
	rtmpChoice,
	onAccount,
	onRemovePoint,
	accountLabel,
	reservationNames,
	state,
	credentials,
	onPatch,
}: InputSectionProps) {
	const { t } = useT();
	const srtCredentials = credentials.filter(
		(c) => c.provider === "SRT_PASSPHRASE",
	);
	const zixiCredentials = credentials.filter((c) => c.provider === "ZIXI");
	const missingCredential = (id: string, choices: CredentialSummaryWire[]) =>
		id && !choices.some((credential) => credential.id === id) ? (
			<option value={id}>
				{id} {t("wizardX.missingParen")}
			</option>
		) : null;
	const srt = state.srt;
	const redundant = state.redundantRtmp;

	const patchSrt = (partial: Partial<LiveWizardState["srt"]>) =>
		onPatch({ srt: { ...srt, ...partial } });
	const patchRedundant = (partial: Partial<LiveWizardState["redundantRtmp"]>) =>
		onPatch({ redundantRtmp: { ...redundant, ...partial } });
	const patchBackup = (index: number, partial: Partial<LiveSrtBackupRow>) => {
		const next = [...srt.backups];
		const current = next[index];
		if (!current) {
			return;
		}
		next[index] = { ...current, ...partial };
		patchSrt({ backups: next });
	};
	/**
	 * Mode switch with the LISTENER port rail: the main input avoids stale
	 * ports via separate listenerPort/callerPort fields, but a backup row has
	 * one `port` — so switching to LISTENER snaps an out-of-range port to
	 * 2089 (the add-row default). The LISTENER select must never render with
	 * a value that matches none of its options.
	 */
	const patchBackupMode = (index: number, mode: "LISTENER" | "CALLER") => {
		const current = srt.backups[index];
		if (!current) {
			return;
		}
		const portValid = SRT_LISTENER_PORTS.includes(
			current.port as (typeof SRT_LISTENER_PORTS)[number],
		);
		patchBackup(index, {
			mode,
			...(mode === "LISTENER" && !portValid ? { port: 2089 } : {}),
		});
	};

	return (
		<div className="space-y-4">
			<Field
				label={t("ui.inputKind")}
				htmlFor="lw-input-kind"
				{...(() => {
					const hintKey = INPUT_KINDS.find(
						(k) => k.value === state.inputKind,
					)?.hintKey;
					return hintKey && state.inputKind !== "RTMP"
						? { help: t(hintKey) }
						: {};
				})()}
			>
				<SelectNative
					id="lw-input-kind"
					className="w-full"
					value={state.inputKind}
					onChange={(e) =>
						onPatch({
							inputKind: e.target.value as LiveInputKind,
							redundantRtmp: clearReservedKeySelection(state).redundantRtmp,
						})
					}
				>
					{INPUT_KINDS.map((kind) => (
						<option
							key={kind.value}
							value={kind.value}
							disabled={
								state.aisaLive?.enabled &&
								kind.value !== "RTMP" &&
								kind.value !== "HLS"
							}
						>
							{kind.value === "REDUNDANT_RTMP"
								? t(
										redundant.pointsMode === "STATIC"
											? "wizardGuide.fixed"
											: "wizardGuide.dynamic",
									)
								: t(kind.labelKey)}
						</option>
					))}
				</SelectNative>
			</Field>
			{state.aisaLive?.enabled ? (
				<p className="text-sm text-zinc-400">{t("aisaLive.supportedInputs")}</p>
			) : null}

			{state.inputKind === "RTMP" && rtmpChoice && !state.aisaLive?.enabled ? (
				<RtmpInputPicker
					choice={rtmpChoice}
					onAccount={onAccount}
					onSelect={(inputId) => onPatch({ rtmp: { inputId } })}
					onFixed={() =>
						onPatch({
							inputKind: "REDUNDANT_RTMP",
							redundantRtmp: {
								...clearReservedKeySelection(state).redundantRtmp,
								pointsMode: "STATIC",
							},
						})
					}
				/>
			) : state.inputKind === "RTMP" ? (
				<div className="space-y-3">
					<Field
						label={t("ui.rtmpInputId")}
						htmlFor="lw-rtmp-input-id"
						help={t(
							state.aisaLive?.enabled
								? "aisaLive.rtmpInputHint"
								: "ui.optionalEmptyTheAccountDefaultResolveBy",
						)}
					>
						<Input
							id="lw-rtmp-input-id"
							className="max-w-sm"
							value={state.rtmp.inputId}
							onChange={(e) =>
								onPatch({ rtmp: { ...state.rtmp, inputId: e.target.value } })
							}
						/>
					</Field>
				</div>
			) : null}

			{state.inputKind === "REDUNDANT_RTMP" ? (
				<div className="space-y-3">
					{redundant.pointsMode === "DYNAMIC" ? (
						<div className="space-y-2">
							<code className="block break-all text-xs text-zinc-400">
								{"rtmp://<encoder-ip>/<application>"}
							</code>
							{redundant.ingestPoints.map((point, index) => (
								<FieldRow key={index}>
									<div className="min-w-0 flex-[1_1_10rem]">
										<Field
											label={t("uiX.namedNField", {
												item: t("uiX.ingestPoint"),
												n: index + 1,
												field: t("uiX.applicationName"),
											})}
											htmlFor={`lw-rr-app-${index}`}
										>
											<Input
												id={`lw-rr-app-${index}`}
												placeholder="liveA"
												value={point.applicationName}
												onChange={(e) => {
													const next = [...redundant.ingestPoints];
													next[index] = {
														...point,
														applicationName: e.target.value,
													};
													patchRedundant({ ingestPoints: next });
												}}
											/>
										</Field>
									</div>
									<div className="min-w-0 flex-[1_1_10rem]">
										<Field
											label={t("ui.streamKey")}
											htmlFor={`lw-rr-key-${index}`}
										>
											<Input
												id={`lw-rr-key-${index}`}
												value={point.streamKey}
												onChange={(e) => {
													const next = [...redundant.ingestPoints];
													next[index] = { ...point, streamKey: e.target.value };
													patchRedundant({ ingestPoints: next });
												}}
											/>
										</Field>
									</div>
									<FieldRowAction>
										<RowRemoveButton
											label={t("uiX.removeNamedN", {
												item: t("uiX.ingestPoint"),
												n: index + 1,
											})}
											onClick={() =>
												patchRedundant({
													ingestPoints: redundant.ingestPoints.filter(
														(_, i) => i !== index,
													),
												})
											}
										/>
									</FieldRowAction>
								</FieldRow>
							))}
							<Button
								variant="secondary"
								size="sm"
								onClick={() =>
									patchRedundant({
										ingestPoints: [
											...redundant.ingestPoints,
											{ applicationName: "", streamKey: "" },
										],
									})
								}
							>
								{t("ui.addIngestPoint")}
							</Button>
						</div>
					) : (
						<div className="space-y-2">
							<div className="space-y-1">
								<p className="font-medium text-xs text-zinc-300">
									{t("wizardGuide.server")}
								</p>
								<CopyableId
									value={STATIC_INGEST_URL}
									label={t("wizardGuide.server")}
								/>
							</div>
							{redundant.staticIngestPoints.length === 2 && (
								<div className="flex flex-wrap items-center gap-2">
									<Button
										size="sm"
										variant="secondary"
										disabled={
											!state.accountId ||
											redundant.staticIngestPoints.every(
												(p) => p.streamKeyType === "ASSIGN",
											)
										}
										onClick={() =>
											patchRedundant({
												staticIngestPoints: redundant.staticIngestPoints.map(
													(p) => ({
														...p,
														streamKeyType: "ASSIGN",
														streamKeyId:
															p.streamKeyType === "ASSIGN" ? p.streamKeyId : "",
													}),
												),
											})
										}
									>
										{t("liveKeys.dual")}
									</Button>
									<span className="text-xs text-zinc-400">
										{t("liveKeys.distinct")}
									</span>
								</div>
							)}
							{redundant.staticIngestPoints.map((point, index) => (
								<FieldRow key={index}>
									<div className="min-w-0 flex-[1_1_10rem]">
										<Field
											label={
												t("wizardGuide.point", { number: index + 1 }) +
												" · " +
												t("uiX.nameField")
											}
											htmlFor={`lw-rr-sname-${index}`}
										>
											<Input
												id={`lw-rr-sname-${index}`}
												value={point.name}
												onChange={(e) => {
													const next = [...redundant.staticIngestPoints];
													next[index] = { ...point, name: e.target.value };
													patchRedundant({ staticIngestPoints: next });
												}}
											/>
										</Field>
									</div>
									<div className="min-w-0 flex-[1_1_10rem]">
										<Field
											label={t("ui.streamKeyConfig")}
											htmlFor={`lw-rr-skc-${index}`}
											help={t("ui.generateCreatesOneAssignUsesAnAccount")}
										>
											<SelectNative
												id={`lw-rr-skc-${index}`}
												value={point.streamKeyType}
												onChange={(e) => {
													const next = [...redundant.staticIngestPoints];
													next[index] = {
														...point,
														streamKeyId: "",
														streamKeyType: e.target
															.value as typeof point.streamKeyType,
													};
													patchRedundant({ staticIngestPoints: next });
												}}
											>
												<option value="">{t("ui.none2")}</option>
												<option value="GENERATE">
													{t("wizardX.generateIngestKey")}
												</option>
												<option value="ASSIGN" disabled={!state.accountId}>
													{t("wizardX.assignIngestKey")}
												</option>
											</SelectNative>
										</Field>
									</div>
									{point.streamKeyType === "ASSIGN" && state.accountId ? (
										<div className="min-w-0 flex-[1_1_15rem]">
											<ReservedKeyPicker
												account={state.accountId}
												accountLabel={accountLabel}
												index={index}
												point={point}
												name={
													reservationNames?.[point.streamKeyId.toLowerCase()]
												}
												others={redundant.staticIngestPoints.flatMap((p, i) =>
													i !== index && p.streamKeyType === "ASSIGN"
														? [p.streamKeyId.toLowerCase()]
														: [],
												)}
												onChoose={(streamKeyId) =>
													patchRedundant({
														staticIngestPoints:
															redundant.staticIngestPoints.map((p, i) =>
																i === index ? { ...p, streamKeyId } : p,
															),
													})
												}
											/>
										</div>
									) : null}
									{redundant.staticIngestPoints.length > 1 && (
										<FieldRowAction>
											<RowRemoveButton
												label={t("uiX.removeNamedN", {
													item: t("uiX.staticPoint"),
													n: index + 1,
												})}
												onClick={() => {
													if (onRemovePoint) {
														onRemovePoint(point);
														return;
													}
													patchRedundant({
														staticIngestPoints:
															redundant.staticIngestPoints.filter(
																(p) => p !== point,
															),
													});
												}}
											/>
										</FieldRowAction>
									)}
								</FieldRow>
							))}
							{redundant.staticIngestPoints.some(
								(p) => p.streamKeyType === "GENERATE",
							) && (
								<p className="text-xs text-zinc-400">
									{t("wizardGuide.automatic")}
								</p>
							)}
							<Button
								id="lw-rr-add"
								variant="secondary"
								size="sm"
								onClick={() =>
									patchRedundant({
										staticIngestPoints: [
											...redundant.staticIngestPoints,
											{
												// Born named  — an empty name prunes
												// to absent and is a measured code-1000 refusal.
												name: staticPointFallbackName(
													redundant.staticIngestPoints.length,
												),
												streamKeyType: "GENERATE",
												streamKeyId: "",
											},
										],
									})
								}
							>
								{t("wizardGuide.add")}
							</Button>
						</div>
					)}
					<details open={redundant.pointsMode === "DYNAMIC"}>
						<summary className="cursor-pointer break-words text-zinc-300 text-sm">
							{t("liveKeys.advanced")}
							{redundant.pointsMode === "STATIC" && (
								<span className="ml-3 text-xs text-zinc-400">
									{t("wizardGuide.count", {
										count: redundant.staticIngestPoints.length,
									})}
								</span>
							)}
						</summary>
						<div className="mt-3 grid min-w-0 gap-3 @min-[32rem]/wizard:grid-cols-2">
							<Field
								label={t("ui.inputName")}
								htmlFor="lw-rr-name"
								help={t("uiX.emptyRedundantRtmpInput")}
							>
								<Input
									id="lw-rr-name"
									value={redundant.name}
									onChange={(e) => patchRedundant({ name: e.target.value })}
								/>
							</Field>
							<Field
								label={t("ui.delayThresholdS")}
								htmlFor="lw-rr-delay"
								help={t("ui.secondsWithoutSignalBeforeSwitchingIngestPoi")}
							>
								<Input
									id="lw-rr-delay"
									type="number"
									className={COMPACT_NUMBER_INPUT_CLASS}
									value={redundant.delayThreshold ?? ""}
									onChange={(e) =>
										patchRedundant({
											delayThreshold: numberOrUndefined(e.target.value),
										})
									}
								/>
							</Field>
						</div>
						<fieldset className="mt-3">
							<legend className="flex items-center gap-1.5 font-medium text-xs text-zinc-300">
								{t("uiX.ingestPoint")}
								<HelpOverlay labelFor={t("uiX.ingestPoint")}>
									{t("ui.ingestPointsExactlyOneModeTheSdk")}
								</HelpOverlay>
							</legend>
							<div className="mt-2 flex flex-wrap gap-x-4 gap-y-2">
								{(
									[
										["DYNAMIC", t("wizardX.dynamicIngest")],
										["STATIC", t("wizardX.staticIngest")],
									] as const
								).map(([mode, label]) => (
									<label
										key={mode}
										className="flex items-center gap-2 text-sm text-zinc-300"
									>
										<input
											type="radio"
											name="lw-rr-mode"
											className="h-4 w-4 accent-emerald-600"
											checked={redundant.pointsMode === mode}
											onChange={() =>
												patchRedundant({
													...clearReservedKeySelection(state).redundantRtmp,
													pointsMode: mode,
												})
											}
										/>
										{label}
									</label>
								))}
							</div>
						</fieldset>
					</details>
				</div>
			) : null}

			{state.inputKind === "SRT" ? (
				<div className="space-y-3">
					<div className="grid min-w-0 gap-3 @min-[32rem]/wizard:grid-cols-2">
						<Field
							label={t("ui.inputName")}
							htmlFor="lw-srt-name"
							help={t("uiX.emptySrtInput")}
						>
							<Input
								id="lw-srt-name"
								value={srt.name}
								onChange={(e) => patchSrt({ name: e.target.value })}
							/>
						</Field>
						<Field
							label={t("ui.mode")}
							htmlFor="lw-srt-mode"
							help={
								srt.mode === "LISTENER"
									? t("ui.bitmovinListensYourEncoderCallsTheEncoder")
									: t("ui.bitmovinDialsYourSourceHost")
							}
						>
							<SelectNative
								id="lw-srt-mode"
								className="w-40 max-w-full"
								value={srt.mode}
								onChange={(e) =>
									patchSrt({ mode: e.target.value as "LISTENER" | "CALLER" })
								}
							>
								<option value="LISTENER">{t("wizardX.srtListen")}</option>
								<option value="CALLER">{t("wizardX.srtCall")}</option>
							</SelectNative>
						</Field>
					</div>
					<div className="grid min-w-0 gap-3 @min-[32rem]/wizard:grid-cols-2">
						{srt.mode === "CALLER" ? (
							<>
								<Field label={t("ui.sourceHost")} htmlFor="lw-srt-host">
									<Input
										id="lw-srt-host"
										placeholder="203.0.113.10"
										value={srt.host}
										onChange={(e) => patchSrt({ host: e.target.value })}
									/>
								</Field>
								<Field label={t("ui.sourcePort")} htmlFor="lw-srt-cport">
									<Input
										id="lw-srt-cport"
										type="number"
										className={COMPACT_NUMBER_INPUT_CLASS}
										value={srt.callerPort ?? ""}
										onChange={(e) =>
											patchSrt({
												callerPort: numberOrUndefined(e.target.value),
											})
										}
									/>
								</Field>
							</>
						) : (
							<Field
								label={t("ui.listenerPort")}
								htmlFor="lw-srt-lport"
								help={t("ui.srtListenerPortsAreRestrictedTo2088")}
							>
								<SelectNative
									id="lw-srt-lport"
									className="w-28 max-w-full"
									value={srt.listenerPort}
									onChange={(e) =>
										patchSrt({ listenerPort: Number(e.target.value) })
									}
								>
									{SRT_LISTENER_PORTS.map((port) => (
										<option key={port} value={port}>
											{port}
										</option>
									))}
								</SelectNative>
							</Field>
						)}
						<Field
							label={t("ui.latencyMs")}
							htmlFor="lw-srt-latency"
							help={t("ui.maxAcceptedTransmissionLatencyBothPartiesMax")}
						>
							<Input
								id="lw-srt-latency"
								type="number"
								className={COMPACT_NUMBER_INPUT_CLASS}
								value={srt.latency ?? ""}
								onChange={(e) =>
									patchSrt({ latency: numberOrUndefined(e.target.value) })
								}
							/>
						</Field>
					</div>
					<div className="grid min-w-0 gap-3 @min-[32rem]/wizard:grid-cols-2">
						<Field
							label={t("ui.passphraseCredential")}
							htmlFor="lw-srt-cred"
							help={t("ui.vaultSrtPassphraseRefThePassphraseItself")}
						>
							<SelectNative
								id="lw-srt-cred"
								value={srt.credentialId}
								onChange={(e) => patchSrt({ credentialId: e.target.value })}
							>
								<option value="">{t("ui.noPassphrase")}</option>
								{missingCredential(srt.credentialId, srtCredentials)}
								{srtCredentials.map((c) => (
									<option key={c.id} value={c.id}>
										{c.label}
									</option>
								))}
							</SelectNative>
							<NewCredentialLink />
						</Field>
						{srt.credentialId ? (
							<Field
								label={t("ui.keyLength")}
								htmlFor="lw-srt-keylen"
								help={t("ui.mustMatchTheVaultedPassphrase12816")}
							>
								<SelectNative
									id="lw-srt-keylen"
									className="w-32 max-w-full"
									value={srt.keyLength}
									onChange={(e) =>
										patchSrt({
											keyLength: Number(e.target.value) as 128 | 256,
										})
									}
								>
									<option value={128}>{t("ui.k128Aes128")}</option>
									<option value={256}>{t("ui.k256Aes256")}</option>
								</SelectNative>
							</Field>
						) : null}
					</div>
					<Field
						label={t("ui.path")}
						htmlFor="lw-srt-path"
						help={t("ui.optionalStreamPathId")}
					>
						<Input
							id="lw-srt-path"
							value={srt.path}
							onChange={(e) => patchSrt({ path: e.target.value })}
						/>
					</Field>

					<div className="rounded-md border border-zinc-800 p-3">
						<WizardSectionHeader
							as="h3"
							title={t("ui.backupSrtInputsFailover")}
							headingClassName="text-xs text-zinc-300"
						>
							<Button
								variant="secondary"
								size="sm"
								onClick={() =>
									patchSrt({
										backups: [
											...srt.backups,
											{
												mode: "LISTENER",
												host: "",
												port: 2089,
												credentialId: "",
												keyLength: 256,
											},
										],
									})
								}
							>
								{t("ui.addBackup")}
							</Button>
						</WizardSectionHeader>
						{srt.backups.length > 0 ? (
							<div className="mt-2 space-y-3">
								<Field
									label={t("ui.failoverDelayThresholdS")}
									htmlFor="lw-srt-bdelay"
									help={t("ui.secondsWithoutSignalBeforeSwitchingToA")}
								>
									<Input
										id="lw-srt-bdelay"
										type="number"
										className={COMPACT_NUMBER_INPUT_CLASS}
										value={srt.backupDelayThreshold ?? ""}
										onChange={(e) =>
											patchSrt({
												backupDelayThreshold: numberOrUndefined(e.target.value),
											})
										}
									/>
								</Field>
								{srt.backups.map((backup, index) => (
									<div
										key={index}
										className="grid items-start gap-3 rounded-md border border-zinc-800 p-3 @min-[32rem]/wizard:grid-cols-2 @min-[44rem]/wizard:grid-cols-3"
									>
										<Field
											label={t("uiX.namedNField", {
												item: t("uiX.backup"),
												n: index + 1,
												field: t("uiX.modeField"),
											})}
											htmlFor={`lw-srt-b-${index}-mode`}
										>
											<SelectNative
												id={`lw-srt-b-${index}-mode`}
												className="w-40 max-w-full"
												value={backup.mode}
												onChange={(e) =>
													patchBackupMode(
														index,
														e.target.value as "LISTENER" | "CALLER",
													)
												}
											>
												<option value="LISTENER">
													{t("wizardX.srtListen")}
												</option>
												<option value="CALLER">{t("wizardX.srtCall")}</option>
											</SelectNative>
										</Field>
										{backup.mode === "CALLER" ? (
											<div className="min-w-0">
												<Field
													label={t("ui.host")}
													htmlFor={`lw-srt-b-${index}-host`}
												>
													<Input
														id={`lw-srt-b-${index}-host`}
														value={backup.host}
														onChange={(e) =>
															patchBackup(index, { host: e.target.value })
														}
													/>
												</Field>
											</div>
										) : null}
										{backup.mode === "LISTENER" ? (
											<Field
												label={t("ui.port")}
												htmlFor={`lw-srt-b-${index}-port`}
											>
												<SelectNative
													id={`lw-srt-b-${index}-port`}
													className="w-28 max-w-full"
													value={backup.port ?? 2089}
													onChange={(e) =>
														patchBackup(index, {
															port: Number(e.target.value),
														})
													}
												>
													{SRT_LISTENER_PORTS.map((port) => (
														<option key={port} value={port}>
															{port}
														</option>
													))}
												</SelectNative>
											</Field>
										) : (
											<Field
												label={t("ui.port")}
												htmlFor={`lw-srt-b-${index}-port`}
											>
												<Input
													id={`lw-srt-b-${index}-port`}
													type="number"
													className={COMPACT_NUMBER_INPUT_CLASS}
													value={backup.port ?? ""}
													onChange={(e) =>
														patchBackup(index, {
															port: numberOrUndefined(e.target.value),
														})
													}
												/>
											</Field>
										)}
										<Field
											label={t("uiX.namedNField", {
												item: t("uiX.backup"),
												n: index + 1,
												field: t("ui.path"),
											})}
											htmlFor={`lw-srt-b-${index}-path`}
											help={t("ui.optionalStreamPathId")}
										>
											<Input
												id={`lw-srt-b-${index}-path`}
												value={backup.path ?? ""}
												onChange={(e) =>
													patchBackup(index, { path: e.target.value })
												}
											/>
										</Field>
										<Field
											label={t("ui.passphraseCredential")}
											htmlFor={`lw-srt-b-${index}-cred`}
										>
											<SelectNative
												id={`lw-srt-b-${index}-cred`}
												value={backup.credentialId}
												onChange={(e) =>
													patchBackup(index, {
														credentialId: e.target.value,
													})
												}
											>
												<option value="">{t("ui.noPassphrase")}</option>
												{missingCredential(backup.credentialId, srtCredentials)}
												{srtCredentials.map((c) => (
													<option key={c.id} value={c.id}>
														{c.label}
													</option>
												))}
											</SelectNative>
										</Field>
										{backup.credentialId ? (
											<Field
												label={t("ui.keyLength")}
												htmlFor={`lw-srt-b-${index}-keylen`}
											>
												<SelectNative
													id={`lw-srt-b-${index}-keylen`}
													className="w-32 max-w-full"
													value={backup.keyLength}
													onChange={(e) =>
														patchBackup(index, {
															keyLength: Number(e.target.value) as 128 | 256,
														})
													}
												>
													<option value={128}>128</option>
													<option value={256}>256</option>
												</SelectNative>
											</Field>
										) : null}
										<FieldRowAction>
											<RowRemoveButton
												label={t("uiX.removeNamedN", {
													item: t("uiX.backup"),
													n: index + 1,
												})}
												onClick={() =>
													patchSrt({
														backups: srt.backups.filter((_, i) => i !== index),
													})
												}
											/>
										</FieldRowAction>
									</div>
								))}
							</div>
						) : (
							<p className="mt-2 text-xs text-zinc-500">
								{t("ui.noBackupsTheSingleSrtConnectionIs")}
							</p>
						)}
					</div>
				</div>
			) : null}

			{state.inputKind === "ZIXI" ? (
				<div className="space-y-3">
					<div className="grid min-w-0 gap-3 @min-[32rem]/wizard:grid-cols-2">
						<Field
							label={t("ui.inputName")}
							htmlFor="lw-zixi-name"
							help={t("uiX.emptyZixiInput")}
						>
							<Input
								id="lw-zixi-name"
								value={state.zixi.name}
								onChange={(e) =>
									onPatch({ zixi: { ...state.zixi, name: e.target.value } })
								}
							/>
						</Field>
						<Field label={t("ui.host")} htmlFor="lw-zixi-host">
							<Input
								id="lw-zixi-host"
								placeholder={t("ui.zixiFeederExampleCom")}
								value={state.zixi.host}
								onChange={(e) =>
									onPatch({ zixi: { ...state.zixi, host: e.target.value } })
								}
							/>
						</Field>
					</div>
					<div className="grid min-w-0 gap-3 @min-[32rem]/wizard:grid-cols-2">
						<Field label={t("ui.port")} htmlFor="lw-zixi-port">
							<Input
								id="lw-zixi-port"
								type="number"
								className={COMPACT_NUMBER_INPUT_CLASS}
								value={state.zixi.port ?? ""}
								onChange={(e) =>
									onPatch({
										zixi: {
											...state.zixi,
											port: numberOrUndefined(e.target.value),
										},
									})
								}
							/>
						</Field>
						<Field label={t("ui.stream")} htmlFor="lw-zixi-stream">
							<Input
								id="lw-zixi-stream"
								value={state.zixi.stream}
								onChange={(e) =>
									onPatch({
										zixi: { ...state.zixi, stream: e.target.value },
									})
								}
							/>
						</Field>
					</div>
					<Field
						label={t("ui.zixiCredential")}
						htmlFor="lw-zixi-cred"
						help={t("ui.vaultZixiRefPasswordAndOrDecryption")}
					>
						<SelectNative
							id="lw-zixi-cred"
							value={state.zixi.credentialId}
							onChange={(e) =>
								onPatch({
									zixi: { ...state.zixi, credentialId: e.target.value },
								})
							}
						>
							<option value="">{t("ui.selectCredential")}</option>
							{missingCredential(state.zixi.credentialId, zixiCredentials)}
							{zixiCredentials.map((c) => (
								<option key={c.id} value={c.id}>
									{c.label}
								</option>
							))}
						</SelectNative>
					</Field>
					<NewCredentialLink />
					<div className="grid min-w-0 gap-3 @min-[32rem]/wizard:grid-cols-2 @min-[42rem]/wizard:grid-cols-3">
						<Field label={t("ui.latencyMs")} htmlFor="lw-zixi-latency">
							<Input
								id="lw-zixi-latency"
								type="number"
								className={COMPACT_NUMBER_INPUT_CLASS}
								value={state.zixi.latency ?? ""}
								onChange={(e) =>
									onPatch({
										zixi: {
											...state.zixi,
											latency: numberOrUndefined(e.target.value),
										},
									})
								}
							/>
						</Field>
						<Field label={t("ui.minBitrateBps")} htmlFor="lw-zixi-minbr">
							<Input
								id="lw-zixi-minbr"
								type="number"
								className={COMPACT_NUMBER_INPUT_CLASS}
								value={state.zixi.minBitrate ?? ""}
								onChange={(e) =>
									onPatch({
										zixi: {
											...state.zixi,
											minBitrate: numberOrUndefined(e.target.value),
										},
									})
								}
							/>
						</Field>
						<Field
							label={t("ui.decryptionType")}
							htmlFor="lw-zixi-dec"
							help={t("ui.sdkPassthroughEGAes128")}
						>
							<Input
								id="lw-zixi-dec"
								value={state.zixi.decryptionType}
								onChange={(e) =>
									onPatch({
										zixi: { ...state.zixi, decryptionType: e.target.value },
									})
								}
							/>
						</Field>
					</div>
				</div>
			) : null}

			{state.inputKind === "HLS" ? (
				<div className="space-y-3">
					<div className="grid min-w-0 gap-3 @min-[32rem]/wizard:grid-cols-2">
						<Field
							label={t("ui.inputName")}
							htmlFor="lw-hls-name"
							help={t("uiX.emptyHlsInput")}
						>
							<Input
								id="lw-hls-name"
								value={state.hlsIn.name}
								onChange={(e) =>
									onPatch({ hlsIn: { ...state.hlsIn, name: e.target.value } })
								}
							/>
						</Field>
						<Field
							label={t("ui.adMarkersSource")}
							htmlFor="lw-hls-markers"
							help={t("ui.whereScte35MarkersAreReadFrom")}
						>
							<SelectNative
								id="lw-hls-markers"
								className="w-40 max-w-full"
								disabled={state.aisaLive?.enabled}
								value={state.hlsIn.adMarkersSource}
								onChange={(e) =>
									onPatch({
										hlsIn: {
											...state.hlsIn,
											adMarkersSource: e.target
												.value as LiveWizardState["hlsIn"]["adMarkersSource"],
										},
									})
								}
							>
								<option value="">{t("ui.default")}</option>
								<option value="MANIFEST">MANIFEST</option>
								<option value="SEGMENTS">SEGMENTS</option>
							</SelectNative>
						</Field>
					</div>
					<Field label={t("ui.sourceUrl")} htmlFor="lw-hls-url">
						<Input
							id="lw-hls-url"
							placeholder="https://origin.example.com/live/stream.m3u8"
							value={state.hlsIn.url}
							onChange={(e) =>
								onPatch({ hlsIn: { ...state.hlsIn, url: e.target.value } })
							}
						/>
					</Field>
					{state.aisaLive?.enabled ? (
						<p className="text-sm text-zinc-400">{t("aisaLive.hlsHint")}</p>
					) : null}
				</div>
			) : null}
			{!streamKeyManagedByIngestPoint(state) &&
			(!state.aisaLive?.enabled || state.inputKind === "RTMP") ? (
				<Field
					label={t("ui.streamKey")}
					htmlFor="lw-streamkey"
					help={t(
						state.aisaLive?.enabled
							? "aisaLive.streamKeyHint"
							: "ui.lettersOnlyAZAZ3",
					)}
				>
					<Input
						id="lw-streamkey"
						className="max-w-md"
						placeholder="myStreamKey"
						value={state.start.streamKey}
						onChange={(event) =>
							onPatch({
								start: { ...state.start, streamKey: event.currentTarget.value },
							})
						}
					/>
				</Field>
			) : null}
		</div>
	);
}
