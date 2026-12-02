"use client";

import type { ReactNode } from "react";
import {
	Fmp4CompatibilityFields,
	StreamConditionsModeField,
} from "@/app/vod/new/packaging-compatibility-fields";
import {
	COMPACT_NUMBER_INPUT_CLASS,
	Collapsible,
} from "@/app/vod/new/wizard-fields";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input, SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import {
	collapseGroup,
	ingestInputPath,
	type LiveInputSelection,
	type LiveMuxingOptions,
	type LiveWizardState,
} from "./build-live-plan";
import { liveStorageOptionsAvailable } from "./live-rendition-options";

/** Source selection stays with the rendition's codec settings. */
export function LiveInputFields({
	idBase,
	state,
	input,
	audio = false,
	onInputChange,
}: {
	idBase: string;
	state: LiveWizardState;
	input?: LiveInputSelection;
	audio?: boolean;
	onInputChange: (input: LiveInputSelection | undefined) => void;
}) {
	const { locale, t } = useT();
	const relativeMode = audio ? "AUDIO_RELATIVE" : "VIDEO_RELATIVE";
	const relative = input?.selectionMode === relativeMode;
	const selectionModes = ["AUTO", "POSITION_ABSOLUTE", relativeMode] as const;
	const patchInput = (patch: Partial<LiveInputSelection>) => {
		// Editing a shared imported selection detaches only this rendition.
		const { key: _key, ...values } = input ?? {};
		onInputChange(collapseGroup({ ...values, ...patch }));
	};
	return (
		<div className="space-y-3">
			<div className="grid items-start gap-3 @min-[32rem]/wizard:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
				<Field
					label={t("wizard.selectionMode")}
					htmlFor={`${idBase}-input-selection-mode`}
				>
					<SelectNative
						id={`${idBase}-input-selection-mode`}
						value={input?.selectionMode ?? ""}
						onChange={(event) => {
							const selectionMode = selectionModes.find(
								(mode) => mode === event.currentTarget.value,
							);
							const resetPosition =
								selectionMode === "AUTO" ||
								(selectionMode === relativeMode) !== relative;
							patchInput({
								selectionMode,
								...(resetPosition ? { position: undefined } : {}),
							});
						}}
					>
						<option value="">{t("wizard.default")}</option>
						<option value="AUTO">
							{locale === "ja"
								? "トラックを自動選択"
								: "Select track automatically"}
						</option>
						<option value="POSITION_ABSOLUTE">
							{locale === "ja"
								? "全トラック内の位置"
								: "Position among all tracks"}
						</option>
						<option value={relativeMode}>
							{audio
								? locale === "ja"
									? "音声トラック内の位置"
									: "Position among audio tracks"
								: locale === "ja"
									? "映像トラック内の位置"
									: "Position among video tracks"}
						</option>
					</SelectNative>
				</Field>
				{input?.selectionMode !== "AUTO" && (
					<Field
						label={t("liveRendition.inputPosition")}
						htmlFor={`${idBase}-input-position`}
						help={
							relative
								? locale === "ja"
									? "同じ種類のトラック内で 0 から数えます。空欄は最初のトラックです。"
									: "Zero-based within this media type. Leave blank for the first track."
								: t("liveRendition.inputPositionHint")
						}
					>
						<Input
							id={`${idBase}-input-position`}
							type="number"
							className={COMPACT_NUMBER_INPUT_CLASS}
							min={0}
							step={1}
							placeholder={audio && !relative ? "1" : "0"}
							value={input?.position ?? ""}
							onChange={(event) =>
								patchInput({
									position:
										event.target.value === ""
											? undefined
											: Number(event.target.value),
								})
							}
						/>
					</Field>
				)}
			</div>
			<Field
				label={t("liveRendition.inputPath")}
				htmlFor={`${idBase}-input-path`}
				help={t("liveRendition.inputPathHint")}
			>
				<Input
					id={`${idBase}-input-path`}
					placeholder={ingestInputPath(state.inputKind)}
					value={input?.inputPath ?? ""}
					onChange={(event) =>
						patchInput({ inputPath: event.target.value || undefined })
					}
				/>
			</Field>
		</div>
	);
}

export function LiveSegmentLengthField({
	id,
	value,
	fallback,
	onChange,
}: {
	id: string;
	value?: number;
	fallback: number;
	onChange: (value: number | undefined) => void;
}) {
	const { t } = useT();
	return (
		<Field label={t("wizard.segmentLengthS")} htmlFor={id}>
			<Input
				id={id}
				className={COMPACT_NUMBER_INPUT_CLASS}
				type="number"
				min={0}
				step="any"
				value={value ?? ""}
				placeholder={String(fallback)}
				onChange={(event) => {
					const length = event.currentTarget.valueAsNumber;
					onChange(Number.isFinite(length) ? length : undefined);
				}}
			/>
		</Field>
	);
}

/** Muxing settings are edited in the Packaging step. */
export function LiveMuxingFields({
	children,
	idBase,
	state,
	muxing,
	container,
	ownsContainer = true,
	conditionalTracks,
	alignVideoTimestamps = false,
	onMuxingChange,
}: {
	children: ReactNode;
	idBase: string;
	state: LiveWizardState;
	muxing?: LiveMuxingOptions;
	container: "FMP4" | "CMAF" | "TS";
	ownsContainer?: boolean;
	conditionalTracks?: boolean;
	alignVideoTimestamps?: boolean;
	onMuxingChange: (muxing: LiveMuxingOptions | undefined) => void;
}) {
	const { t } = useT();
	const storage = liveStorageOptionsAvailable(state);
	const { segmentLength, ...mediaOptions } = muxing ?? {};
	const patchMuxing = (patch: Partial<LiveMuxingOptions>) =>
		onMuxingChange(collapseGroup({ ...muxing, ...patch }));
	const namingField = (key: "segmentNamingTemplate" | "segmentNaming") => (
		<Field
			label={t(
				key === "segmentNaming"
					? "liveRendition.segmentNaming"
					: "liveRendition.segmentTemplate",
			)}
			htmlFor={`${idBase}-media-${key}`}
			help={t(
				key === "segmentNaming"
					? "liveRendition.segmentNamingHint"
					: "liveRendition.segmentTemplateHint",
			)}
		>
			<Input
				id={`${idBase}-media-${key}`}
				value={muxing?.[key] ?? ""}
				disabled={
					key === "segmentNaming"
						? muxing?.segmentNamingTemplate !== undefined
						: muxing?.segmentNaming !== undefined
				}
				placeholder={`seg_${key === "segmentNamingTemplate" ? "{rand_chars:8}_" : ""}%number%.${container === "TS" ? "ts" : "m4s"}`}
				onChange={(event) =>
					patchMuxing({ [key]: event.target.value || undefined })
				}
			/>
		</Field>
	);
	return (
		<div className="space-y-3">
			<div className="flex min-w-0 flex-wrap items-start gap-x-4 gap-y-3">
				{children}
				{ownsContainer ? (
					<LiveSegmentLengthField
						id={`${idBase}-segmentLength`}
						value={segmentLength}
						fallback={state.segmentLength}
						onChange={(segmentLength) => patchMuxing({ segmentLength })}
					/>
				) : null}
				{storage && ownsContainer ? (
					<div className="min-w-0 grow basis-64">
						<Field
							label={t("liveRendition.outputPath")}
							htmlFor={`${idBase}-media-path`}
							help={t("liveRendition.outputPathHint")}
						>
							<Input
								id={`${idBase}-media-path`}
								value={muxing?.path ?? ""}
								placeholder={t("wizard.default")}
								onChange={(event) =>
									patchMuxing({ path: event.target.value || undefined })
								}
							/>
						</Field>
					</div>
				) : (
					<p className="basis-full text-xs text-zinc-500">
						{t(
							storage
								? "liveRendition.ownContainerRequired"
								: "liveRendition.storageRequired",
						)}
					</p>
				)}
			</div>
			{ownsContainer && (storage || container === "FMP4") ? (
				<Collapsible summary={t("wizardX.muxingDetails")}>
					{storage ? (
						<div className="grid items-start gap-3 @min-[36rem]/wizard:grid-cols-2">
							{namingField("segmentNamingTemplate")}
							{namingField("segmentNaming")}
							{container === "FMP4" && !muxing?.initSegmentNameTemplate ? (
								<Field
									label={t("liveRendition.initName")}
									htmlFor={`${idBase}-media-initSegmentName`}
								>
									<Input
										id={`${idBase}-media-initSegmentName`}
										placeholder="init.mp4"
										value={muxing?.initSegmentName ?? ""}
										onChange={(event) =>
											patchMuxing({
												initSegmentName: event.target.value || undefined,
											})
										}
									/>
								</Field>
							) : null}
						</div>
					) : null}
					{container === "FMP4" ? (
						<Fmp4CompatibilityFields
							inline
							idBase={`${idBase}-media`}
							value={muxing ?? {}}
							allowInitTemplate={storage}
							alignVideoTimestamps={alignVideoTimestamps}
							onChange={patchMuxing}
						/>
					) : null}
				</Collapsible>
			) : null}
			{ownsContainer && conditionalTracks ? (
				<StreamConditionsModeField
					id={`${idBase}-streamConditionsMode`}
					value={muxing?.streamConditionsMode}
					onChange={(streamConditionsMode) =>
						patchMuxing({ streamConditionsMode })
					}
				/>
			) : null}
			{collapseGroup(mediaOptions) &&
			(!storage ||
				!ownsContainer ||
				(container !== "FMP4" &&
					mediaOptions.initSegmentName !== undefined)) ? (
				<Button
					variant="secondary"
					size="sm"
					onClick={() => onMuxingChange(collapseGroup({ segmentLength }))}
				>
					{t("liveRendition.clearMediaSettings")}
				</Button>
			) : null}
		</div>
	);
}
